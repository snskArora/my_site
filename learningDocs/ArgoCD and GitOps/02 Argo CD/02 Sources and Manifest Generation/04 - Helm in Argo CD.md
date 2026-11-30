#argocd #repo-server #manifests #sync

# Helm in Argo CD

> [!abstract] What you will learn
> - Why Argo CD runs `helm template` and never `helm install`, and what that removes: releases, `helm ls`, `helm rollback`, live `lookup`, and the install/upgrade distinction.
> - The three ways to point an Application at a chart (a chart directory in Git, a Helm repository, an OCI registry through the Helm source type) and how each resolves `targetRevision`.
> - Exactly how `spec.source.helm` becomes a `helm template` command line, and the resulting value precedence, from the chart's `values.yaml` up to `fileParameters`.
> - How chart dependencies are built, which credentials they use, and why a dependency can fail with "not permitted in project".
> - The exact mapping from Helm hook annotations to Argo CD hooks and waves, including the cases where Argo CD behaves differently from Helm.
> - Why charts that generate random data or call `lookup` drift forever, and how to fix them.
> - How to debug a chart that renders differently in Argo CD than on your laptop.

## The problem

Helm is the most common way to package Kubernetes software, and most third-party software ships as a chart. Helm is also a deployment tool in its own right: `helm install` and `helm upgrade` render a chart, apply it, store a release record in the cluster, run hooks, and keep a history you can roll back to. Argo CD does all of those jobs itself, with Git (or a registry) as the record instead of a release Secret. If both tools tried to manage the same objects, they would fight over ownership, history and hooks.

Argo CD resolves this by using Helm for one thing only: turning a chart plus values into plain manifests. Everything after that (diff, apply, hooks, pruning, history, rollback) is Argo CD's. That decision is simple to state and has consequences that surprise almost every team the first time: `helm ls` shows nothing, `pre-install` and `pre-upgrade` hooks run on every sync, `lookup` returns nothing, and `helm.sh/resource-policy: keep` does not stop a prune. This chapter explains each of them from the source.

How the repo server schedules, caches and isolates rendering is in [[04 - The Repo Server]]; how Argo CD decides a source is a Helm chart is in [[01 - Application Sources and Tool Detection]]. Charts pulled as generic OCI artifacts are in [[05 - OCI Sources]], and combining a public chart with values from your own Git repository is in [[06 - Multiple Sources]].

## Template, not install

Argo CD's FAQ says it directly: Argo CD "runs `helm template` and then deploys the resulting manifests on the cluster instead of doing `helm install`" (`docs/faq.md` at v3.6.3). The repo server image ships one Helm binary, Helm 4 (version 4.3.2 at v3.6.3, from `hack/tool-versions.sh`). The `spec.source.helm.version` field survives only for backward compatibility: `NewCmd` in `util/helm/cmd.go` accepts `""`, `v3` and `v4` and runs the same binary for all three, and rejects anything else.

```mermaid
flowchart LR
    subgraph H["helm install / upgrade"]
        H1["render chart"] --> H2["apply to cluster"]
        H2 --> H3["store release Secret"]
        H2 --> H4["run hooks by event"]
    end
    subgraph A["Argo CD"]
        A1["repo server: helm template"] --> A2["controller: diff against live"]
        A2 --> A3["sync: apply in phases and waves"]
        A3 --> A4["history in Application status"]
    end
```

`helm template` is Helm's own install action run in client-side dry-run mode. Reading Helm 4.3.2 (`pkg/cmd/template.go` and `pkg/action/install.go` in the Helm repository) gives the exact consequences:

| What a chart can observe | Under `helm install` | Under Argo CD (`helm template`) |
|---|---|---|
| A release record | Secret `sh.helm.release.v1.<name>.v<n>` in the namespace | None. `helm ls`, `helm history` and `helm rollback` see nothing |
| `.Release.IsInstall` / `.Release.IsUpgrade` | True on first install / true on upgrade | `IsInstall` is always true and `IsUpgrade` always false (`install.go`: `IsUpgrade` is honoured only with the `--is-upgrade` flag, which Argo CD never passes) |
| `lookup` | Reads live objects from the cluster | Returns an empty map: the engine only wires the real `lookup` when it has a cluster connection, and client dry-run has none (`pkg/engine/funcs.go`, `pkg/engine/engine.go`) |
| `getHostByName` | Real DNS (Domain Name System, name-to-address) lookup only with `--enable-dns` | Returns an empty string; Argo CD never passes `--enable-dns` |
| `.Capabilities.KubeVersion` and `.Capabilities.APIVersions` | Discovered from the cluster | Passed in by Argo CD from the destination cluster's cached version and API list, through `--kube-version` and `--api-versions` |
| `.Release.Name` | The release name | The Application's name, or `spec.source.helm.releaseName` |
| `.Release.Namespace` | `--namespace` | `spec.source.helm.namespace`, else `spec.destination.namespace` |
| Hooks | Run by Helm per lifecycle event | Rendered into the output; Argo CD maps them onto its own hooks (later section) |
| CRDs (custom resource definitions, the schemas that add new resource kinds) in `crds/` | Installed before templates, never upgraded | Included in the output (`--include-crds`) unless `skipCrds: true`, then applied and diffed like any other object |

Because the destination cluster supplies `Capabilities`, the same chart and values can render differently for two clusters. That is why the cluster's version and API list are part of the manifest cache key ([[04 - The Repo Server]]).

> [!warning] Charts that branch on install versus upgrade
> A chart that does something only `if .Release.IsUpgrade`, or that reuses an existing Secret through `lookup`, takes the install branch on every render under Argo CD. A password generated "only on first install" is regenerated on every render, and the Application is OutOfSync forever. The fix is to supply the value yourself (see "Non-deterministic charts" below).

## Three ways to point at a chart

| Source shape | Spec | How `targetRevision` is resolved | Where the chart comes from |
|---|---|---|---|
| Chart directory in Git | `repoURL` = Git URL, `path` = directory containing `Chart.yaml` | Like any Git source: branch, tag or SHA, resolved to a commit | The checked-out repository; tool detection finds `Chart.yaml` |
| Chart in a Helm repository | `repoURL` = `https://...` repository, `chart` = chart name, `targetRevision` = version or constraint | An exact semantic version is used as is. Anything else is matched against the repository's `index.yaml` with `versions.MaxVersion` | `helm pull --repo <repoURL> <chart> --version <v>` |
| Chart in an OCI registry, Helm source type | `repoURL` = registry and namespace **without** `oci://` (for example `registry.example.com/charts`), `chart` = chart name | Exact version as is; otherwise the registry's tag list, with `_` in tags turned back into `+` | `helm pull oci://<repoURL>/<chart> --version <v>` |

A fourth shape, `repoURL: oci://registry.example.com/charts/podinfo` with `path: .` and no `chart`, is not the Helm source type at all: it is an OCI source that happens to contain a chart, handled by Argo CD's own OCI client. [[05 - OCI Sources]] compares the two.

The discriminator is in `pkg/apis/application/v1alpha1/types.go`: `IsOCI()` is true when `repoURL` starts with `oci://`, `IsHelm()` is true when `chart` is set, and `runRepoOperation` in `reposerver/repository/repository.go` checks `IsOCI()` first. `IsHelmOciRepo` in `util/helm/client.go` treats a `repoURL` with no scheme and a host part as an OCI registry, which is why the Helm-type OCI form must leave out `oci://`. A repository Secret of `type: helm` with `enableOCI: "true"` does the same for registries whose URL alone is ambiguous (`docs/operator-manual/declarative-setup.md`).

`validateSourcePermissions` in `util/argo/argo.go` rejects a `chart` source with an empty `targetRevision` ("spec.source.targetRevision is required if the manifest source is a helm chart"): unlike Git, there is no `HEAD` for a chart repository.

### Caches for repository charts

Charts from Helm repositories and Helm-type OCI registries pass through two caches before rendering (both in `util/helm/client.go`):

- **The index (or tag list) cache.** `GetIndex` stores the repository's `index.yaml` in Redis for the revision cache expiration (default 3 minutes, the same TTL as Git references; TTL, time to live). A periodic refresh can therefore miss a chart version published less than 3 minutes ago when `targetRevision` is a constraint. The index download is capped by `--helm-registry-max-index-size` (default `1G`).
- **The chart archive cache.** `ExtractChart` keeps the downloaded `.tgz` on the repo server's disk and reuses it until it is older than the repository cache expiration (`--repo-cache-expiration`, default 24 hours; wired in `cmd/argocd-repo-server/commands/argocd_repo_server.go` as `HelmChartCacheExpiration`). A hard refresh calls `CleanChartCache` and downloads it again. Each render extracts the archive into a fresh randomised directory, limited by `--helm-manifest-max-extracted-size` (default `1G`).

Charts that live in Git use neither cache; they are part of the checkout.

## From spec.source.helm to a command line

`helmTemplate` in `reposerver/repository/repository.go` builds a `helm.TemplateOpts` and `Cmd.template` in `util/helm/cmd.go` turns it into arguments. At v3.6.3 the command is assembled in this order:

```
helm template <release-name> . \
  --namespace <ns> --kube-version <v> \
  --set k=v ... --set-string k=v ... --set-file k=path ... \
  --values <valueFiles in order> ... --values <temp file holding values/valuesObject> \
  --api-versions <group/version/kind> ... \
  --include-crds [--skip-schema-validation] [--skip-tests]
```

Each field of `spec.source.helm` maps to one piece:

| Field | Becomes | Notes from the code |
|---|---|---|
| (none) | release name = Application name | `helmTemplate` uses the name part of the Application's instance name |
| `releaseName` | positional release name | Must be a DNS-1123 subdomain (lowercase letters, digits, `-` and `.`, the Kubernetes naming rule from RFC 1123) of at most 53 characters (`ValidateReleaseName`). Passed as the positional `NAME` argument, never through `--name-template` (see the security note below) |
| `namespace` | `--namespace` | Default is the destination namespace (`GetNamespaceOrDefault`) |
| `kubeVersion`, `apiVersions` | `--kube-version`, `--api-versions` | Default is the destination cluster's version and API list |
| `valueFiles` | one `--values` each, in order | Resolved relative to the chart directory, globs expanded, `$ref/...` resolved to another source ([[06 - Multiple Sources]]), URLs allowed only for schemes in `helm.valuesFileSchemes` |
| `ignoreMissingValueFiles` | drops missing files | Without it, a missing local file is still passed, and Helm fails |
| `values` or `valuesObject` | written to a random temp file, passed as the last `--values` | `ValuesYAML()` uses `valuesObject` if it is set and ignores `values` entirely; the two are not merged |
| `parameters` | `--set` (or `--set-string` with `forceString: true`) | Stored in a map keyed by name, so a repeated name keeps the last value. Values go through build-environment substitution (`$ARGOCD_APP_NAME` and friends) |
| `fileParameters` | `--set-file` | Path resolved like a value file, may use `$ref` |
| `skipCrds` | omits `--include-crds` | Argo CD includes `crds/` by default, Helm's `template` does not |
| `skipSchemaValidation`, `skipTests` | `--skip-schema-validation`, `--skip-tests` | |
| `passCredentials` | `--pass-credentials` on `helm pull` and `helm repo add` | Lets Helm send repository credentials to a different host that serves the chart archive |
| `version` | nothing | Accepted values `""`, `v3`, `v4`; all run Helm 4 |

### Value precedence

Helm merges values in a fixed order: the chart's own `values.yaml`, then each `--values` file left to right, then `--set-json`, `--set`, `--set-string`, `--set-file` and `--set-literal` (`MergeValues` in Helm's `pkg/cli/values/options.go`). Combined with the argument order above, the effective precedence in Argo CD is:

```mermaid
flowchart BT
    V0["chart values.yaml (lowest)"] --> V1["valueFiles, in list order"]
    V1 --> V2["values or valuesObject (one temp file)"]
    V2 --> V3["parameters (--set)"]
    V3 --> V4["parameters with forceString (--set-string)"]
    V4 --> V5["fileParameters (--set-file, highest)"]
```

This matches the documented `parameters > valuesObject > values > valueFiles > chart values.yaml` (`docs/user-guide/helm.md`), with two refinements the docs do not spell out: `valuesObject` and `values` are alternatives rather than layers, and among parameters a `forceString` entry beats a plain one for the same key, and `fileParameters` beat both.

### Glob value files

At v3.6.3 `valueFiles` entries may be glob patterns (doublestar syntax, including `**`). `getResolvedValueFiles` expands each pattern in place, in lexical order, so the alphabetically last file wins. A file listed explicitly is skipped by any glob that matches it and keeps its explicit position, so `envs/*.yaml` followed by `envs/prod.yaml` puts `prod.yaml` last. Every match must stay inside the repository root, after resolving symlinks (`verifyGlobMatchesWithinRoot`). A pattern that matches nothing raises a `ComparisonError` ("values file glob ... matched no files") unless `ignoreMissingValueFiles` is set. Remote URLs are never expanded.

### Remote value files

A value file may be an `http` or `https` URL: `helm.valuesFileSchemes` in `argocd-cm` defaults to `https, http` (`util/settings/settings.go`), and `ResolveValueFilePathOrUrl` in `util/io/path/resolved.go` rejects other schemes. The URL is handed to Helm, which fetches it from inside the repo server at render time. Two consequences: the content is not pinned by any commit or chart version, so the 24-hour manifest cache can serve stale values; and anyone who can set `valueFiles` can make the repo server issue HTTP requests to any address it can reach. Restricting `helm.valuesFileSchemes` (for example to `https` only, or to nothing your tenants need) is part of hardening the repo server ([[04 - Threat Model - Repo Server and Manifest Generation]]).

> [!danger] The release name used to be a template
> Before v3.6.3, Argo CD passed the release name to Helm as `--name-template`, which Helm evaluates as a Go template with the Sprig function library. GitHub security advisory (GHSA) GHSA-v2hj-322q-6cg4 (published 2026-11-24, fixed in v3.6.3, v3.5.9 and v3.4.15) describes the impact: anyone who could set `spec.source.helm.releaseName` could render the repo server's environment variables, which include `REDIS_PASSWORD` in default installations, into manifests or error messages, or leak them through DNS. v3.6.3 passes the name as Helm's positional `NAME` argument, which Helm treats as a literal, and validates it in `ValidateReleaseName` both in `helmTemplate` and at the point of use. If you run an older patch line, upgrade.

## Chart dependencies

A chart can declare dependencies in `Chart.yaml`. Argo CD does not run `helm dependency build` up front. `helmTemplate` runs `helm template` first, and only if Helm's error matches `IsMissingDependencyErr` ("found in Chart.yaml, but missing in charts/ directory", or the older `requirements.yaml` form) does it call `runHelmBuild` and template again. Charts that vendor their dependencies in `charts/` therefore never trigger a download.

When a build is needed:

1. `getHelmDependencyRepos` reads the `dependencies[].repository` entries of `Chart.yaml`. `https://` and `oci://` URLs are used directly; `@name` and `alias:name` refer to an Argo CD repository by name; other schemes (for example `file://`) are skipped, because those dependencies are already on disk.
2. `getHelmRepos` matches each one against the Helm and OCI repositories that the Application's project permits, by URL then by name, then against credential templates by URL prefix. Only these dependency repositories are added; the patched behaviour from advisory GHSA-94mc-2ch7-r5r5 (fixed in v2.6.13, v2.7.8 and v2.8.0) means one broken repository entry no longer breaks every chart.
3. `helm.DependencyBuild` logs in to OCI registries (`helm registry login`, password on standard input) or runs `helm repo add` for classic repositories, then `helm dependency build`. If any dependency registry is marked `insecureOCIForceHttp`, the whole build runs with `--plain-http`, because Helm has no per-repository switch.
4. `runHelmBuild` serialises builds per chart directory with `manifestGenerateLock` and writes the `.argocd-helm-dep-up` marker so the build runs once per checkout ([[04 - The Repo Server]]).

If the build fails with "is not a valid chart repository or cannot be reached" or "could not download", `helmTemplate` checks each dependency URL against the project's `sourceRepos` and, if one is not permitted, returns `PermissionDenied`: "helm repos ... are not permitted in project ...". A dependency on a public repository therefore has to be listed in `sourceRepos` just like a direct source.

## Helm hooks become Argo CD hooks

`helm template` prints hook manifests along with everything else (`pkg/cmd/template.go` in Helm appends `rel.Hooks` to the output unless `--no-hooks` is given, which Argo CD never passes). The controller then decides what each hook means. That decision is in gitops-engine (`gitops-engine/pkg/sync/hook/`) and in `controller/hook.go`. How Argo CD runs hooks, phases and waves is the subject of [[06 - Sync Phases, Waves and Hooks]]; this section covers only the translation.

| Helm annotation | What Argo CD does at v3.6.3 | Where |
|---|---|---|
| `helm.sh/hook: pre-install` | PreSync hook | `hook/helm/type.go`, `hookTypes` |
| `helm.sh/hook: pre-upgrade` | PreSync hook | same |
| `helm.sh/hook: post-install` | PostSync hook | same |
| `helm.sh/hook: post-upgrade` | PostSync hook | same |
| `helm.sh/hook: pre-delete` | PreDelete hook, run when the Application is deleted; never applied during a sync | `controller/hook.go`, `hookTypeAnnotations` |
| `helm.sh/hook: post-delete` | PostDelete hook, run after the Application's resources are deleted; never applied during a sync | same |
| `helm.sh/hook: crd-install` | Not a hook: the object is applied as a normal resource | `hook/helm/hook.go`, `IsHook` |
| `helm.sh/hook: test`, `pre-rollback`, `post-rollback`, any other value | Treated as a hook with no phase, so it is never applied | `IsHook` is true, `Types` is empty, `syncPhases` returns nothing |
| `helm.sh/hook-weight: "<n>"` | Sync wave `<n>`, for any resource (hook or not) without its own `argocd.argoproj.io/sync-wave` | `syncwaves/waves.go`, `Wave` |
| `helm.sh/hook-delete-policy` | `before-hook-creation`, `hook-succeeded`, `hook-failed` become the Argo CD policies of the same meaning; other values are ignored | `hook/helm/delete_policy.go` |
| `helm.sh/resource-policy: keep` | The resource is not deleted when the Application is cascade-deleted. It **is** still pruned by a sync if it disappears from the chart | `controller/appcontroller.go`, `shouldBeDeleted` |

Several rules sit behind the table:

- **Argo CD annotations win, per resource.** `hook.Types` reads `argocd.argoproj.io/hook` first and looks at `helm.sh/hook` only if that produced nothing. The upstream docs say "if you define any Argo CD hooks, all Helm hooks will be ignored"; the code at v3.6.3 does this per object, not per Application. A chart can mix Helm-annotated and Argo-annotated hooks on different objects.
- **Delete policies are merged, not overridden.** `hook.DeletePolicies` collects both `argocd.argoproj.io/hook-delete-policy` and `helm.sh/hook-delete-policy` values. If neither is present, the policy is `BeforeHookCreation`.
- **Install and upgrade are the same event.** Every sync is "the" event, so a chart's `pre-install` and `pre-upgrade` hooks both run in PreSync on every sync, in weight order. A database-migration Job written for `pre-upgrade` also runs on the very first sync.
- **Weights become waves for everything.** `syncwaves.Wave` falls back to `helm.sh/hook-weight` for any object. A chart that sets `hook-weight` on ordinary resources (it has no meaning to Helm there) changes Argo CD's apply order.
- **Hooks are applied, not created.** Upstream notes that Argo CD applies hook manifests (`kubectl apply` semantics), so a named hook that already exists is updated rather than recreated unless its delete policy removes it first. With the default `BeforeHookCreation`, the previous run's object is deleted before the new one is created.
- **`resource-policy: keep` is narrower than in Helm.** Helm skips deleting a `keep` resource on uninstall, upgrade and rollback (`pkg/kube/client.go` and `pkg/action/resource_policy.go` in Helm). In Argo CD it only feeds `shouldBeDeleted`, the cascade-delete check, exactly like `argocd.argoproj.io/sync-options: Delete=false`. To keep a resource that leaves the chart from being pruned, add `argocd.argoproj.io/sync-options: Prune=false` ([[05 - Sync Options]]).

## Non-deterministic charts

The repo server renders the chart on every manifest-cache miss, and the controller compares the result with the live objects on every refresh. A chart whose output changes from render to render can never be Synced. The upstream Helm guide names the classic case: `randAlphaNum` in a default password (`docs/user-guide/helm.md`, "Random Data"). The same applies to `genCA`, `genSelfSignedCert`, `uuidv4`, `now`, and to anything derived from `lookup`, which returns empty under `helm template`.

The fix is to make the input explicit: set the value through `valuesObject`, a value file or `parameters`, or move generated secrets out of the chart (an external secret store or a pre-created Secret, see [[05 - Secrets in GitOps]]). For fields the cluster legitimately changes, use `ignoreDifferences` ([[03 - Diff Customization and ignoreDifferences]]); do not use it to hide a password that changes on every render, because every sync would still apply a new one.

## The release name and the tracking label

`.Release.Name` defaults to the Application name, so a chart's `app.kubernetes.io/instance: {{ .Release.Name }}` label agrees with the label Argo CD uses for tracking in label mode. The upstream docs warn that setting `releaseName` to something else breaks that agreement: Argo CD overwrites `app.kubernetes.io/instance` with the Application name, and selectors in the chart that use the release name stop matching. Annotation-based tracking avoids the clash ([[04 - Resource Tracking]]).

## Example

Ravi installs a public chart for Asha's team: `podinfo` from a Helm repository at `https://charts.example.com`, version constraint `6.7.*`, into namespace `podinfo` on the `staging` cluster. He wants a fixed release name, a values file per environment kept in the chart's sibling repository (shown in [[06 - Multiple Sources]]; here inline values are enough), one parameter forced to a string, and the chart's CRDs left out because the platform installs them separately.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: podinfo-staging
  namespace: argocd
spec:
  project: team-asha
  source:
    repoURL: https://charts.example.com
    chart: podinfo
    targetRevision: 6.7.*
    helm:
      releaseName: podinfo
      skipCrds: true
      valuesObject:
        replicaCount: 2
        ingress:
          enabled: true
          hosts:
            - host: podinfo.staging.example.com
              paths:
                - path: /
                  pathType: Prefix
      parameters:
        - name: ui.message
          value: "staging build $ARGOCD_APP_NAME"
        - name: podAnnotations.team
          value: "0042"
          forceString: true
  destination:
    name: staging
    namespace: podinfo
  syncPolicy:
    syncOptions:
      - CreateNamespace=true
```

What the repo server does with it, following the code:

1. `newHelmClientResolveRevision` sees that `6.7.*` is not an exact version, reads `index.yaml` from Redis or from `https://charts.example.com/index.yaml`, and picks the highest `6.7.x`.
2. `ExtractChart` pulls `podinfo-6.7.x.tgz` (or reuses the cached archive) and extracts it into a random directory.
3. `helmTemplate` builds, roughly: `helm template podinfo . --namespace podinfo --kube-version <staging version> --set ui.message=staging build podinfo-staging --set-string podAnnotations.team=0042 --values <temp file> --api-versions ...`. No `--include-crds`, because `skipCrds` is true. The `$ARGOCD_APP_NAME` in the parameter was substituted before the call.
4. `"0042"` stays a string because of `forceString`; with plain `--set`, Helm would parse it as the number 42.

The chart also ships this hook (a Helm template, so not standalone YAML):

```yaml
# not-validated: Helm template with Go template expressions
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ .Release.Name }}-db-migrate
  annotations:
    helm.sh/hook: pre-install,pre-upgrade
    helm.sh/hook-weight: "-5"
    helm.sh/hook-delete-policy: before-hook-creation,hook-succeeded
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: registry.example.com/podinfo/migrate:6.7.0
```

Under Argo CD this Job is a PreSync hook (both events map to PreSync, and the type list is deduplicated into one phase), in wave -5, deleted before the next run is created and again when it succeeds. It runs before every sync of `podinfo-staging`, including the first.

> [!info] Built from `docs/user-guide/helm.md`, `reposerver/repository/repository.go` (`helmTemplate`, `newHelmClientResolveRevision`), `util/helm/cmd.go` (`template`) and `gitops-engine/pkg/sync/hook/` at v3.6.3. The chart name and hosts are illustrative.

## Under the hood

The order below is the order the code runs for a chart from a Helm repository; a chart in Git replaces steps 1 and 2 with the Git checkout described in [[04 - The Repo Server]].

1. **`reposerver/repository/repository.go`, `runRepoOperation`.** `source.IsOCI()` is checked first, then `source.IsHelm()` (chart set), else Git. For Helm, `newHelmClientResolveRevision` builds a `helm.Client` with the index cache and randomised chart paths; `versions.IsVersion` short-circuits exact versions; otherwise `GetTags` (OCI) or `GetIndex` plus `index.GetEntries(chart).Tags()` (classic) feed `versions.MaxVersion`.
2. **Same function, Helm branch.** On `noCache` (hard refresh) `CleanChartCache` deletes the cached archive. `ExtractChart` (in `util/helm/client.go`) takes a per-archive lock, checks the archive's age against `helmChartCacheExpiration`, downloads with `Cmd.Fetch` (`helm pull --repo`) or `Cmd.PullOCI` (`helm pull oci://`) after an optional `helm registry login`, and extracts with `files.Untgz` under the size limit. The out-of-bounds symlink check runs on the extracted chart, then `operation` is called with the chart directory as both repository root and application path.
3. **`GenerateManifests`.** `GetAppSourceType` detects Helm (it is explicit when `chart` is set) and calls `helmTemplate`.
4. **`helmTemplate`.** Parses the instance name to get the default release name, parses the Kubernetes version with `parseKubeVersion` (which strips non-semantic suffixes some Helm versions reject), fills `TemplateOpts` from `spec.source.helm` (validating `releaseName`, resolving value files with `getResolvedValueFiles`, writing `ValuesYAML()` to a UUID-named temp file, splitting parameters into `Set` and `SetString`, resolving `fileParameters`), substitutes build-environment variables into parameter values, computes dependency repositories with `getHelmRepos`, and creates the wrapper with `helm.NewHelmApp`.
5. **`util/helm/helm.go`, `Template` → `util/helm/cmd.go`, `template`.** `cleanupChartLockFile` arranges to delete a `Chart.lock` that Helm creates during templating (it would break a later `helm dependency build`); the release name is validated and added positionally; flags are appended in the order shown earlier; `cleanSetParameters` escapes unescaped commas unless the value is a `{...}` list. `runWithStdin` runs `helm` with `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `HELM_CONFIG_HOME` pointed at a per-command temporary directory, so no Helm state is shared between renders, and with the repository's proxy settings. Errors mentioning `--api-versions` have the long API list replaced by `<api versions removed>`.
6. **Missing dependencies.** If `IsMissingDependencyErr`, `runHelmBuild` → `helm.DependencyBuild` (registry login or `repo add` per dependency repository, then `helm dependency build`), then `Template` again; a failure is checked against `ProjectSourceRepos` for the `PermissionDenied` message.
7. **Output.** `kube.SplitYAML` splits the output into objects; `redactPaths` replaces the random repository paths and the temp values file path in the recorded command. Back in `GenerateManifests`, `List` kinds are unpacked and tracking metadata is set on every object except CRDs.
8. **Sync time (controller and gitops-engine).** `sync/reconcile.go`, `splitHooks`, separates objects where `hook.IsHook` is true. `sync/sync_phase.go`, `syncPhases`, gives each hook its phases from `hook.Types`; a Helm hook whose event has no mapping gets none and is never applied. `sync/sync_task.go`, `wave`, uses `syncwaves.Wave`, which falls back to `helm.sh/hook-weight`. On Application deletion, `controller/hook.go`, `isHookOfType`, recognises `helm.sh/hook: pre-delete` and `post-delete`, and `controller/appcontroller.go`, `shouldBeDeleted`, honours `helm.sh/resource-policy: keep`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `helm ls` in the namespace shows nothing | Argo CD never creates a Helm release | Expected. Use Argo CD's history and rollback; do not run `helm upgrade` on the same objects |
| Application permanently OutOfSync on a Secret or certificate | Chart generates random data, or uses `lookup` to reuse an existing value | Supply the value explicitly in values or parameters; move generated secrets out of the chart |
| `pre-upgrade` migration Job runs on the first sync and fails because the schema does not exist yet | `pre-install` and `pre-upgrade` both map to PreSync; there is no upgrade-only event | Make the hook idempotent; or detect the state inside the Job |
| A resource removed from the chart is deleted even though it has `helm.sh/resource-policy: keep` | `keep` only stops cascade deletion of the Application, not pruning | Add `argocd.argoproj.io/sync-options: Prune=false`, or disable prune for the Application |
| Chart's `test` hook Pod never runs | `test` has no Argo CD mapping; such hooks get no phase | Run tests from a PostSync hook you write, or outside Argo CD |
| Ordinary resources apply in an unexpected order | The chart sets `helm.sh/hook-weight` on non-hook resources; Argo CD treats it as a wave | Override with `argocd.argoproj.io/sync-wave` (it takes precedence), or patch the chart |
| `invalid helm release name ...: must be no more than 53 characters` | Application name (the default release name) longer than Helm allows, or an invalid `releaseName` | Set a short, valid `spec.source.helm.releaseName` |
| `helm repos ... are not permitted in project ...` | A chart dependency's repository is not in the project's `sourceRepos` | Add the dependency repository to `sourceRepos`, or vendor the dependency into `charts/` |
| `values file glob "..." matched no files` | A glob in `valueFiles` matches nothing at this revision | Add the files, fix the pattern, or set `ignoreMissingValueFiles` |
| `the URL scheme '...' is not allowed` | A remote value file uses a scheme not in `helm.valuesFileSchemes` | Use an allowed scheme, or change the setting deliberately |
| New chart version not picked up for a few minutes after publishing | The Helm index is cached for the revision cache TTL (3 minutes) | Refresh the Application (a user refresh skips the revision cache) or wait |
| Chart re-published under the same version, old content still deployed | Archive cached on disk for 24 hours, manifests cached for 24 hours | Never re-publish a version; if it happened, hard refresh |
| `Capabilities.APIVersions.Has` branch renders the wrong way | Cluster API list is cached per cluster, or the chart checks a group/version the cluster does not serve | Set `spec.source.helm.apiVersions` explicitly, or check the cluster's API list in the cluster cache |
| A parameter value like `0042` or `true` turns into a number or boolean | `--set` parses types | Use `forceString: true` |
| A `values` block in the Application is ignored | `valuesObject` is also set, and it replaces `values` | Use one of the two |

## Debugging

- **See the rendered output.** `argocd app manifests <app> --source git` prints what the repo server generated for the current target revision. Compare it with `argocd app manifests <app> --source live`.
- **See the effective parameters.** `argocd app get <app> --show-params` shows the Helm parameters Argo CD knows for the source (for multi-source Applications, add `--source-position <n>` or `--source-name <name>`). The upstream Helm guide notes a known UI limitation: values set through `values` or `valueFiles` are not all shown there, although rendering uses them.
- **Read the error condition.** Rendering failures surface as a `ComparisonError` condition on the Application. When Helm itself fails, the message contains the failing command line (credentials redacted by `redactor`, random paths replaced with `<path to cached source>`) followed by Helm's standard error, so it is usually enough to reproduce the problem.
- **Reproduce locally.** Run the same `helm template` on your own machine: release name, `--namespace`, the same `--values` files in the same order, a temp file with your `valuesObject`, `--set`/`--set-string`/`--set-file` from parameters, `--include-crds` unless you skip CRDs, and the destination's `--kube-version` and `--api-versions`. Missing `--api-versions` is the most common reason a chart renders differently on a laptop.
- **Force a fresh download and render.** `argocd app get <app> --hard-refresh` bypasses the manifest cache, the index cache and the chart archive cache.
- **Repo server logs.** At info level, `getResolvedValueFiles` logs `resolved value files: [...]` and `GetIndex` logs `took to get index` with the seconds spent. Failed `helm` commands are logged by `util/exec` with the redacted command line.
- **Hook decisions.** At gitops-engine debug verbosity, the sync context logs `Skipping hook` when it removes hook objects from the normal resource tasks. Which hook ran in which phase is visible in the sync result's resource list (`argocd app get <app>` after a sync).

## When to use Helm in Argo CD

| Situation | Use | Why |
|---|---|---|
| Installing third-party software published as a chart | Helm source (chart from its repository) plus values | Track upstream versions without copying the chart |
| Third-party chart plus values kept in your own Git repository | Multi-source: chart source plus a `ref` source for value files ([[06 - Multiple Sources]]) | Values are reviewed in Git; chart stays upstream |
| Your own application, many environments with small differences | Helm chart in Git with a values file per environment, or Kustomize overlays ([[03 - Kustomize in Argo CD]]) | Both work; Helm suits parameterised templates, Kustomize suits patching plain YAML |
| You need to patch something the chart does not expose | Kustomize with `helmCharts` ([[03 - Kustomize in Argo CD]]), a post-render step in a plugin ([[07 - Config Management Plugins]]), or a fork | Argo CD's Helm integration has no post-renderer |
| You must see a reviewed diff of the final YAML in Git before deploy | Render in CI (continuous integration, the pipeline that builds and tests on every commit) or with the Source Hydrator (Beta) and commit the output ([[09 - The Source Hydrator]]) | Helm rendering in Argo CD happens after merge |
| A chart depends on install/upgrade distinctions, live `lookup`, or test hooks | Reconsider, or adapt the chart | None of these behave as in Helm |

## Sources

- `argo-cd` `docs/user-guide/helm.md` at v3.6.3 (value precedence, glob value files, hooks table, random data, release name warning, `--skip-tests`)
- `argo-cd` `docs/faq.md` at v3.6.3, "After deploying my Helm application with Argo CD I cannot see it with `helm ls`"
- `argo-cd` `docs/operator-manual/declarative-setup.md` at v3.6.3, Helm repositories and `enableOCI`
- `argo-cd` `docs/user-guide/sync-options.md` at v3.6.3, "No Resource Deletion"
- `argo-cd` `hack/tool-versions.sh` at v3.6.3 (`HELM_VERSION=4.3.2`)
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `runRepoOperation`, `newHelmClientResolveRevision`, `helmTemplate`, `getResolvedValueFiles`, `verifyGlobMatchesWithinRoot`, `getHelmRepos`, `getHelmDependencyRepos`, `runHelmBuild`, `redactPaths`, `parseKubeVersion`, `GenerateManifests`
- `argo-cd` `util/helm/cmd.go` at v3.6.3: `NewCmd`, `template`, `TemplateOpts`, `ValidateReleaseName`, `cleanSetParameters`, `cleanupChartLockFile`, `runWithStdin`, `Fetch`, `PullOCI`, `RegistryLogin`, `RepoAdd`, `dependencyBuild`
- `argo-cd` `util/helm/helm.go` at v3.6.3: `Template`, `DependencyBuild`, `IsMissingDependencyErr`, `ResourcePolicyAnnotation`
- `argo-cd` `util/helm/client.go` at v3.6.3: `ExtractChart`, `CleanChartCache`, `GetIndex`, `IsHelmOciRepo`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSourceHelm`, `HelmParameter`, `IsOCI`, `IsHelm`, `GetNamespaceOrDefault`, `GetKubeVersionOrDefault`, `GetAPIVersionsOrDefault`
- `argo-cd` `pkg/apis/application/v1alpha1/values.go` at v3.6.3: `ValuesYAML`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `helm.valuesFileSchemes` default
- `argo-cd` `util/io/path/resolved.go` at v3.6.3: `ResolveValueFilePathOrUrl`
- `argo-cd` `util/argo/argo.go` at v3.6.3: `validateSourcePermissions`
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go` at v3.6.3: Helm size flags, `HelmChartCacheExpiration`
- `argo-cd` `gitops-engine/pkg/sync/hook/hook.go`, `hook/delete_policy.go`, `hook/helm/hook.go`, `hook/helm/type.go`, `hook/helm/delete_policy.go`, `hook/helm/weight.go`, `syncwaves/waves.go`, `sync_phase.go`, `sync_task.go`, `reconcile.go` at v3.6.3
- `argo-cd` `controller/hook.go` (`hookTypeAnnotations`, `isHookOfType`) and `controller/appcontroller.go` (`shouldBeDeleted`) at v3.6.3
- Helm v4.3.2 source: `pkg/cmd/template.go` (template is install in client dry-run, hooks appended, `--include-crds`, `--is-upgrade`), `pkg/action/install.go` (`IsInstall`/`IsUpgrade`), `pkg/action/action.go` (`renderResources`, `interactWithServer`), `pkg/engine/engine.go` and `pkg/engine/funcs.go` (`lookup`, `getHostByName`), `pkg/cli/values/options.go` (`MergeValues` order), `pkg/release/v1/hook.go` (hook events), `pkg/kube/client.go` and `pkg/action/resource_policy.go` (`resource-policy: keep`), https://github.com/helm/helm/tree/v4.3.2 (read 2026-11-30)
- GitHub security advisory GHSA-v2hj-322q-6cg4, "Helm release name is evaluated as a template, disclosing repo-server environment variables", https://github.com/argoproj/argo-cd/security/advisories/GHSA-v2hj-322q-6cg4 (read 2026-11-30)
- GitHub security advisory GHSA-94mc-2ch7-r5r5, "A broken Helm repository entry stops Helm dependency builds for all projects", https://github.com/argoproj/argo-cd/security/advisories/GHSA-94mc-2ch7-r5r5 (read 2026-11-30)

## Key takeaways

- Argo CD uses Helm only to render: `helm template`, then its own diff, sync, hooks, pruning and history. There is no Helm release, so Helm's CLI sees nothing.
- Under `helm template`, `.Release.IsInstall` is always true, `lookup` returns empty, and `Capabilities` come from the destination cluster as passed in by Argo CD.
- Precedence: chart `values.yaml` < `valueFiles` (in order) < `values` or `valuesObject` (never both) < `parameters` < `forceString` parameters < `fileParameters`.
- `skipCrds: false` (the default) means Argo CD adds `--include-crds`, the opposite of plain `helm template`.
- Dependencies are built only when Helm reports them missing, only from the dependency repositories, and each must be permitted by the project.
- Hook mapping: `pre-install` and `pre-upgrade` → PreSync, `post-install` and `post-upgrade` → PostSync, `pre-delete`/`post-delete` → deletion hooks, `crd-install` → normal resource, everything else → never applied. `hook-weight` → wave for any resource. Argo CD's own hook annotation wins per object.
- `helm.sh/resource-policy: keep` stops cascade deletion only; it does not stop pruning.
- Upgrade to a patch that includes the GHSA-v2hj-322q-6cg4 fix: before it, the release name was a template that could read the repo server's environment.

## Common misconceptions

- **"Argo CD runs `helm upgrade --install` for me."** It runs `helm template` and applies the output itself. Nothing Helm-specific is stored in the cluster.
- **"`pre-upgrade` hooks only run on upgrades."** Argo CD cannot tell install from upgrade; both map to PreSync and run on every sync.
- **"If I use one Argo CD hook annotation, Helm hook annotations are ignored for the whole app."** At v3.6.3 the override is per object: `hook.Types` ignores `helm.sh/hook` only on an object that also has `argocd.argoproj.io/hook`. Delete policies from both are merged.
- **"`helm.sh/resource-policy: keep` protects the resource like it does in Helm."** Only against Application deletion. A sync with prune enabled still deletes it when it leaves the chart.
- **"`values` and `valuesObject` are merged."** `valuesObject` replaces `values` completely.
- **"`spec.source.helm.version: v3` makes Argo CD use Helm 3."** The repo server ships only Helm 4; `v3` is accepted for compatibility and runs the same binary.
- **"A chart's `lookup` sees my cluster."** Under `helm template` in client mode it returns an empty map.

## Self-check questions

1. List the four things a chart can observe differently under Argo CD than under `helm install`, and say what each one becomes.
2. An Application sets `valueFiles: [base.yaml, prod.yaml]`, `values: "replicas: 3"`, `valuesObject: {replicas: 4}` and a parameter `replicas=5` with `forceString: true`. What value does the chart see, and as what type?
3. A Job has `helm.sh/hook: pre-upgrade` and `argocd.argoproj.io/hook: PostSync`. A ConfigMap in the same chart has `helm.sh/hook: post-install`. In which phases do they run?
4. Why does a chart with a `charts/` directory full of vendored dependencies never trigger `helm dependency build` in Argo CD?
5. Your Application named `payments-gateway-europe-west-production-blue-canary-01` fails with a release-name error after an upgrade to v3.6.3. Why, and what is the fix?
6. Give two reasons a remote `https://` value file is risky in a multi-tenant Argo CD.

> [!success]- Answers
> 1. (a) No release record: `helm ls`/`history`/`rollback` see nothing. (b) `.Release.IsInstall` is always true and `IsUpgrade` false. (c) `lookup` returns an empty map (and `getHostByName` an empty string). (d) `Capabilities.KubeVersion` and `APIVersions` are the destination cluster's, passed by Argo CD through `--kube-version` and `--api-versions`. Hooks are also different: they are rendered and mapped onto Argo CD hooks.
> 2. `5`, as a string. `valueFiles` are lowest, `valuesObject` replaces `values` (so the temp file contains `replicas: 4`), and the parameter goes to `--set-string`, which Helm merges after the values files.
> 3. The Job is a PostSync hook only: the Argo CD annotation produced a type, so `hook.Types` ignores `helm.sh/hook` on that object. The ConfigMap is a PostSync hook from its Helm annotation. Per-object precedence means both annotation styles work side by side.
> 4. `helmTemplate` runs `helm template` first and only runs `helm dependency build` when Helm's error says a dependency is missing from `charts/`. With everything vendored, the first template succeeds.
> 5. The release name defaults to the Application name, and it is longer than Helm's 53-character limit for release names. v3.6.3 validates release names in `ValidateReleaseName` (Helm enforces the same rule). Set a short `spec.source.helm.releaseName`.
> 6. The content is not pinned to any commit or chart version, so it can change without a Git change (and stale values can be served from the 24-hour cache). And Helm fetches the URL from inside the repo server, so anyone who can set `valueFiles` can make the repo server send HTTP requests to internal addresses. Restrict `helm.valuesFileSchemes`.

## Exercises

1. Read `util/helm/cmd.go`, `template`, at v3.6.3 and write down the exact argument list for an Application with two value files, a `valuesObject`, one plain parameter, one `forceString` parameter and `skipCrds: false`. Then predict what Helm does with a key present in all of them.
2. Pick a public chart you use. Search its templates for `randAlphaNum`, `genCA`, `lookup`, `.Release.IsUpgrade` and `helm.sh/hook`. For each hit, predict the Argo CD behaviour from this chapter and decide what you would set in values to make it deterministic.
3. Read `gitops-engine/pkg/sync/hook/hook.go` and `controller/hook.go`. Draw a decision tree that, given an object's annotations, outputs "normal resource", "sync hook in phases X", "deletion hook" or "never applied".
4. Design a migration Job for a chart that must run only when the database schema version is older than the application version. Explain why the hook annotation alone cannot express "upgrade only" in Argo CD and where your idempotency check lives.
5. On your own cluster (optional), render the same chart with `helm template` with and without `--api-versions` for a CRD the chart checks with `.Capabilities.APIVersions.Has`, and compare the output.

## What changed in your mental model?

Before: Argo CD "deploys Helm charts", so Helm semantics apply. After: Argo CD treats a chart as a function from values and cluster capabilities to YAML, and everything Helm would do after rendering is replaced by Argo CD's own model. Install and upgrade collapse into "sync", release state disappears, hooks become phases and waves through a small fixed mapping, and the only Helm-specific behaviours left at deploy time are the annotations that mapping recognises.

## Can you explain this to a teammate?

A teammate says "our chart's `pre-upgrade` migration Job ran on the first deploy and broke, and `helm history` is empty, so Argo CD must be misusing Helm". In two minutes, explain that Argo CD runs `helm template`, why there is no history in Helm, why `pre-install` and `pre-upgrade` both become PreSync, and how to make the Job safe.

## Red-team this design

> Ravi's platform team lets every tenant create Applications in a shared project whose `sourceRepos` is `['*']`. Tenants deploy charts from any public repository. To make life easy, `helm.valuesFileSchemes` is left at its default and tenants commonly use `valueFiles` pointing at raw URLs on internal wikis. Several charts set `helm.sh/resource-policy: keep` on PersistentVolumeClaims and rely on that to protect data. A database chart creates its admin password with `randAlphaNum` and the team hides the resulting diff with `ignoreDifferences` on the Secret. The Argo CD instance is on v3.6.2.

What can go wrong?

> [!success]- Discussion
> - **v3.6.2 and `releaseName`:** any tenant who can set `spec.source.helm.releaseName` can exploit GHSA-v2hj-322q-6cg4 to read the repo server's environment, including `REDIS_PASSWORD`, through manifests, error messages or DNS. Upgrade to v3.6.3.
> - **`sourceRepos: ['*']`:** tenants can pull charts and dependencies from anywhere, including registries they control (which also matters for oversized-artifact and tar-extraction issues in the repo server). Restrict `sourceRepos` per project; dependency repositories must then be listed too.
> - **Remote value files with `http` allowed:** values are unpinned and fetched in plain text, and any tenant can make the repo server request internal URLs. Limit `helm.valuesFileSchemes`, keep values in Git, and use multi-source `$ref` instead.
> - **`resource-policy: keep` on PVCs:** it protects against Application deletion only. If a chart upgrade renames or drops the PVC and the Application prunes, the PVC is deleted. Add `Prune=false` on PVCs or disable prune.
> - **`randAlphaNum` plus `ignoreDifferences`:** the diff is hidden, but every sync applies a new random password to the Secret while the database keeps the old one, breaking clients on the next sync. Set the password explicitly or use an external secret.

## Common interview and system-design question

*"How does Argo CD deploy a Helm chart, and what are the gotchas compared with using Helm directly?"* A strong answer says Argo CD renders with `helm template` in the repo server and applies the result itself, so there is no release and Helm's CLI is blind. It explains value precedence and where each Application field goes, that `Capabilities` come from the destination cluster, and that `lookup` and install/upgrade branching do not work. It gives the hook mapping (install and upgrade both PreSync or PostSync, delete hooks only on Application deletion, test hooks ignored, weights as waves) and the `resource-policy: keep` limitation. Strong candidates mention non-deterministic templates and how to fix them, dependency repositories needing project permission, chart and index caching, and the release-name advisory as a reminder that tenant-controlled Helm inputs are an attack surface.

## What to build next

Write a short internal guide for chart authors on your platform: a checklist of what not to rely on under Argo CD (`lookup`, `IsUpgrade`, random data, test hooks, `keep`) and the annotation to use instead for each. Then read [[05 - OCI Sources]] to see the other way charts reach the repo server.

**Next:** [[05 - OCI Sources]]
