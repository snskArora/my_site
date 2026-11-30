#argocd #argocd-core #manifests #repo-layout

# Multiple sources

> [!abstract] What you will learn
> - What `spec.sources` changes compared with `spec.source`, and when Argo CD uses one or the other.
> - How the controller generates manifests source by source, merges them, and resolves duplicates with `RepeatedResourceWarning`.
> - How a `ref` source and `$ref/...` value files let a chart from one repository use values from another, and every rule the code enforces on them.
> - How revisions, caching, webhooks, history, rollback and the `argocd` CLI (command-line interface) behave when an Application has several sources.
> - The failure modes specific to multi-source Applications, and how to debug them.
> - When multiple sources are the right tool, and when an ApplicationSet, App of Apps or Kustomize is better.

## The problem

The most common Argo CD question about Helm is some form of "how do I use the upstream chart but keep my values in my own Git repository?". With a single source, the chart and its values must come from the same place: either you copy the chart into Git (and then track upstream releases by hand), or you put values inline in the Application (and lose the reviewable, per-environment value files the team wants). A related need is adding a few extra objects (a NetworkPolicy, an ExternalSecret) next to a third-party chart without forking it.

`spec.sources` solves both. An Application can list several sources; Argo CD renders each one and treats the union as the desired state, and a Helm source can read value files from another source in the list. The upstream documentation is blunt about the limits: the feature "is **NOT** destined as a generic way to group different/unrelated applications", and "if you find yourself using more than 2-3 items in the `sources` array then you are almost certainly abusing this feature" (`docs/user-guide/multiple_sources.md` at v3.6.3).

This chapter builds on [[04 - Helm in Argo CD]] (value files, precedence) and [[04 - The Repo Server]] (locks, caches). Multiple sources is a stable feature at v3.6.3: it does not appear in `docs/operator-manual/feature-maturity.md`.

## source versus sources

`ApplicationSpec` in `pkg/apis/application/v1alpha1/types.go` has three ways to say where manifests come from, and the accessors decide which one wins:

| Spec | `HasMultipleSources()` | `GetSources()` returns |
|---|---|---|
| `spec.sourceHydrator` set (Beta) | false | the hydrator's sync source only ([[09 - The Source Hydrator]]) |
| `spec.sources` with one or more entries | true | `spec.sources` |
| only `spec.source` | false | `[spec.source]` |

So `spec.source` is ignored whenever `spec.sources` is non-empty, and an Application with a one-element `sources` list is still a multi-source Application: it gets the multi-source validation, `ref` handling and `status.sync.revisions` instead of `status.sync.revision`.

Each entry is a full `ApplicationSource` with two fields that matter only here:

- `ref`: a name for the source so others can refer to it as `$<ref>`. `GetRefSources` in `util/argo/argo.go` requires it to match `^[a-zA-Z0-9_-]+$` and to be unique across the list ("invalid sources: multiple sources had the same `ref` key").
- `name`: a label shown in the web UI, used by the CLI's `--source-name`, and used in error messages instead of "source 2 of 3".

`validateSourcePermissions` changes too: in multi-source mode each source needs `repoURL` and at least one of `path`, `chart` or `ref`, and each `repoURL`, including a ref-only one, must be permitted by the project's `sourceRepos` ("application repo ... is not permitted in project ...").

## How manifests are generated and merged

```mermaid
sequenceDiagram
    participant C as "Controller (GetRepoObjs)"
    participant R as "Repo server"
    C->>C: "GetRefSources: map $ref to repository and targetRevision"
    loop "each entry of spec.sources, in order"
        C->>R: "GenerateManifest(source i, RefSources, HasMultipleSources=true)"
        alt "ref-only source (no path, Git)"
            R-->>C: "resolved commit SHA, no manifests"
        else "source with path or chart"
            R->>R: "resolve own revision and referenced $ref revisions"
            R->>R: "cache lookup (key includes referenced SHAs)"
            R->>R: "check out referenced repos, render"
            R-->>C: "manifests and revision"
        end
    end
    C->>C: "concatenate in source order"
    C->>C: "NormalizeTargetObjects: duplicates keep the last, RepeatedResourceWarning"
```

The controller's `GetRepoObjs` in `controller/state.go` loops over the sources **sequentially**, one `GenerateManifest` call per source, each with its own revision, its own manifest cache entry and its own error. A failure in any source fails the whole comparison ("failed to generate manifest for source 2 of 3: ..."). The rendering time of a multi-source Application is the sum of its sources.

Each source is rendered with its own tool: a Helm chart, a Kustomize overlay and a plain directory can sit in one Application. All objects get the same Application tracking metadata; nothing records which source produced an object.

The results are concatenated in list order and passed through `NormalizeTargetObjects`. It groups objects by group, kind, namespace and name; when a key appears more than once it adds an `ApplicationConditionRepeatedResourceWarning` condition ("Resource ... appeared N times among application resources.") and keeps only the **last** object. Upstream presents this as a feature: a later Git source can replace one object from an earlier chart. It is a whole-object replacement, not a merge or patch, and it is a warning condition on the Application for as long as the duplicate exists.

## Value files from another source

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: prometheus-staging
  namespace: argocd
spec:
  project: platform
  destination:
    name: staging
    namespace: monitoring
  sources:
    - repoURL: https://prometheus-community.github.io/helm-charts
      chart: prometheus
      targetRevision: 25.27.0
      helm:
        valueFiles:
          - $values/monitoring/prometheus/values.yaml
          - $values/monitoring/prometheus/values-staging.yaml
    - repoURL: https://git.example.com/platform/values.git
      targetRevision: main
      ref: values
```

The second source has `ref: values` and no `path`, so it produces no manifests; it exists only so the first can say `$values/...`. The rules, all from `reposerver/repository/repository.go`:

- **Only Helm consumes `$ref`.** `resolveReferencedSources` and `runManifestGenAsync` look for `$` only in `spec.source.helm.valueFiles` and `spec.source.helm.fileParameters[].path`. A Kustomize or directory source cannot read files from a `ref` source.
- **`$ref` must be the first path segment, and the path is relative to the referenced repository's root.** `getResolvedRefValueFile` replaces the first segment with the checkout directory of the referenced repository and resolves the rest with `ResolveValueFilePathOrUrl`, rooted at that checkout, so `..` and symlinks cannot escape it. This holds even when the `ref` source also has a `path`: `$values` always means the repository root.
- **Build-environment variables are substituted after the `$ref` is resolved**, so `$values/envs/$ARGOCD_APP_NAME/values.yaml` works and the `$values` prefix is never mistaken for an environment variable.
- **Globs work inside the referenced repository** (`$values/envs/*.yaml`), with the symlink boundary check against that repository's root.
- **A `ref` source must be a Git repository.** The referenced revision is resolved with `newClientResolveRevision` and checked out with `checkoutRevision`, the Git client. A `ref` source with `chart` set is rejected: "source has a 'chart' field defined, but Helm charts are not yet not supported for 'ref' sources" (sic). An OCI repository (a container registry artifact, see [[05 - OCI Sources]]) cannot serve value files either.
- **One revision per repository per render.** If two `$ref` names used by the same source point to the same repository at different `targetRevision` values, rendering fails with "cannot reference multiple revisions for the same repository". If the referenced repository is the same repository as the Helm source itself but resolves to a different commit, rendering fails with "cannot reference a different revision of the same repository". The checkout directory is per repository, so two commits cannot be present at once.
- **Unknown names fail clearly.** A `$name` with no matching `ref` gives "source referenced "$name", which is not one of the available sources (...)", or "... but no source has a 'ref' field defined".

A `ref` source that also has a `path` plays both roles: it is rendered as a normal source and can be referenced for value files.

### What a ref source does to caching and locking

For each `$ref` it uses, the Helm source's request resolves the referenced repository's `targetRevision` to a commit SHA before the cache lookup (`resolveReferencedSources`, called from `runRepoOperation`). Those SHAs go into the manifest cache key (`NewManifestKey` in `reposerver/cache/cache.go`, through `appSourceKeyJSON` and `getRefTargetRevisionMappingForCacheKey`). A commit to the values repository therefore invalidates exactly the Helm sources that reference it, even when the chart version is unchanged.

On a cache miss, `runManifestGenAsync` takes the repository lock on each referenced repository at its resolved SHA, in shared mode, using the referenced repository's own clone depth, checks it out, and runs the out-of-bounds symlink check before rendering ([[04 - The Repo Server]] explains the lock). The locks are held until the render finishes.

## Revisions, status, history and the CLI

A multi-source Application records one revision per source, index-aligned with `spec.sources`, in every place a single-source Application records one:

| Where | Single source | Multiple sources |
|---|---|---|
| Comparison result | `status.sync.revision` | `status.sync.revisions[]` |
| Sync request | `operation.sync.revision` | `operation.sync.revisions[]` |
| Sync result | `status.operationState.syncResult.revision` | `...syncResult.revisions[]` and `sources[]` |
| History | `status.history[].revision` | `status.history[].revisions[]` and `sources[]` |

A `ref`-only source still gets an entry: the repo server short-circuits it in `GenerateManifest` and returns only the resolved commit SHA. For change detection, `evaluateRevisionChanges` in `controller/state.go` compares each source's new revision with the synced one at the same index. Ref sources always report "no change" on their own, because their changes are evaluated through the source that references them, and any source that has `ref` sources in the Application is never short-circuited as unchanged.

The CLI addresses sources by 1-based position or by `name`:

- `argocd app get <app> --show-params --source-position 2` (or `--source-name values`).
- `argocd app set <app> --source-position 1 --helm-set replicaCount=3`.
- `argocd app sync <app> --revisions 25.28.0 --source-positions 1` to sync one source to a different revision. `resolveSourceRevisions` in `server/application/application.go` applies the same rules as for a single source: the `override` RBAC (role-based access control) action is required when `application.sync.requireOverridePrivilegeForRevisionSync` is `"true"` in `argocd-cm` (default false, `RequireOverridePrivilegeForRevisionSync` in `util/settings/settings.go`), and the sync is refused while automated sync is enabled ("Cannot sync source ... auto-sync currently set to ...").
- `argocd app manifests <app> --revisions ... --source-positions ...` to render specific revisions.
- `argocd app create` cannot build a multi-source Application from `--repo`/`--path` flags; use `--file app.yaml` (the source-related flags are then ignored).

Rollback works: `Rollback` in `server/application/application.go` restores both `sources` and `revisions` from the history entry, and, as for single sources, refuses while automated sync is enabled.

## Webhooks and refresh

The webhook handler in `util/webhook/webhook.go` iterates over every source of every Application, including `ref` sources, and refreshes the Application if a pushed repository matches one of them and the changed files match that source's refresh paths ([[12 - Reconciliation Timing and Webhooks]]). A push to the values repository therefore refreshes the chart Application. The webhook's cache-warming shortcut (moving cached manifests to the new commit when no relevant file changed) is not available for Applications with `ref` sources: `storePreviouslyCachedManifests` returns "moving manifest cache is currently not supported for multi-source applications".

## Example

Ravi deploys `ingress-nginx` from its upstream chart to `staging` and `prod`. Values live in `platform/values.git`, reviewed by the platform team. Each environment also needs a NetworkPolicy and a `PodDisruptionBudget` that the chart does not provide; those live in the same values repository under `extras/`. He wants the chart version pinned per environment and the values to follow `main`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: ingress-nginx-prod
  namespace: argocd
spec:
  project: platform
  destination:
    name: prod
    namespace: ingress-nginx
  sources:
    - name: chart
      repoURL: https://kubernetes.github.io/ingress-nginx
      chart: ingress-nginx
      targetRevision: 4.11.3
      helm:
        releaseName: ingress-nginx
        valueFiles:
          - $values/ingress-nginx/values-common.yaml
          - $values/ingress-nginx/values-prod.yaml
        ignoreMissingValueFiles: true
    - name: values
      repoURL: https://git.example.com/platform/values.git
      targetRevision: main
      ref: values
      path: extras/ingress-nginx/prod
  syncPolicy:
    automated:
      prune: true
    syncOptions:
      - CreateNamespace=true
```

How it plays out:

- The `values` source has both `ref` and `path`, so it is rendered (the NetworkPolicy and PodDisruptionBudget in `extras/ingress-nginx/prod`) and it serves `$values/...` files to the chart. The value file paths start at the repository root, not at `extras/...`.
- `status.sync.revisions` holds `["4.11.3", "<commit SHA of main>"]`.
- A merge to `main` that edits `values-prod.yaml` changes the referenced SHA in the chart source's cache key, so the chart is re-rendered with the new values; a webhook from `git.example.com` refreshes the Application immediately.
- If someone adds a `Service` named `ingress-nginx-controller` under `extras/` to "fix" the chart's Service, the Git copy wins (it comes later in the list), and the Application carries a `RepeatedResourceWarning` until one copy is removed.
- To test a values branch on `staging` only, Ravi must disable automated sync there (or change `targetRevision` in Git); `argocd app sync --revisions <branch> --source-positions 2` is refused while auto-sync is on.

> [!info] Built from `docs/user-guide/multiple_sources.md`, `controller/state.go` (`GetRepoObjs`, `evaluateRevisionChanges`, `NormalizeTargetObjects`), `reposerver/repository/repository.go` (`GenerateManifest`, `resolveReferencedSources`, `runManifestGenAsync`, `getResolvedRefValueFile`) and `server/application/application.go` (`resolveSourceRevisions`) at v3.6.3. Chart versions are illustrative.

## Under the hood

1. **`pkg/apis/application/v1alpha1/types.go`.** `HasMultipleSources` (hydrator absent and `len(Sources) > 0`), `GetSources`, `GetSource` (the first entry for multi-source), `IsRef`, `RefTarget` and `RefTargetRevisionMapping` (map from `$name` to repository, target revision and chart).
2. **`util/argo/argo.go`, `ValidatePermissions` → `validateSourcePermissions`.** Per-source required fields and `IsSourcePermitted` for each `repoURL`.
3. **`controller/state.go`, `GetRepoObjs`.** `argo.GetRefSources` validates `ref` names and builds the map (using requested revisions when a sync or rollback asks for specific ones); `argo.GetSyncedRefSources` builds the same map at the revisions in `status.sync.revisions`. For each source in order: `evaluateRevisionChanges` (skips ref sources; treats "same revision and no ref sources" as unchanged; otherwise may call `UpdateRevisionForPaths`), then `GenerateManifest` with `HasMultipleSources` and `RefSources`; manifests are appended in order. Timings are logged as `GetRepoObjs stats`.
4. **`reposerver/repository/repository.go`, `GenerateManifest`.** A ref-only Git source (no `path`, not OCI, not Helm) returns just the resolved revision. Inside `operation`, a multi-source entry with neither `path` nor `chart` also returns no manifests.
5. **`runRepoOperation` → `resolveReferencedSources`.** For the Helm source's `$` value files and file parameters, finds each `RefTarget`, rejects charts, and resolves each referenced repository's revision once (`repoRefs`, keyed by normalised URL). These SHAs feed both cache checks.
6. **`runManifestGenAsync`.** Repeats the lookup, enforces the one-revision-per-repository rules, takes `repoLock.Lock` on each referenced repository's clone with `checkoutRevision` (own depth), runs the symlink check, then `GenerateManifests`. `NewManifestKey` includes `RefSources` and the referenced SHAs.
7. **`helmTemplate` → `getResolvedValueFiles` / `getResolvedRefValueFile`.** Maps `$name/...` to a path inside the referenced checkout (found through `gitRepoPaths.GetPathIfExists` on the normalised URL), with environment substitution afterwards and glob expansion bounded by that checkout.
8. **`controller/state.go`, `NormalizeTargetObjects`.** Sets missing namespaces, groups by resource key, emits `RepeatedResourceWarning`, keeps the last object.
9. **`server/application/application.go`.** `resolveSourceRevisions` for multi-source syncs with `SourcePositions`; `Rollback` restores `Sources` and `Revisions` from history.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `spec.source` changes have no effect | `spec.sources` is non-empty, so `spec.source` is ignored | Edit `spec.sources`; remove the stale `spec.source` |
| `RepeatedResourceWarning: Resource ... appeared 2 times` | Two sources render the same group/kind/namespace/name | Intentional override: accept the warning, or better, override through chart values; otherwise remove one copy |
| An object from the chart "loses" fields after adding a Git source | The later duplicate replaced the whole object, it was not merged | Put the complete object in the Git source, or use chart values or Kustomize patches instead |
| `source referenced "$vals", which is not one of the available sources (...)` | Typo in the `$` name, or `ref` missing on the values source | Match `$name` to a `ref` exactly |
| `... Helm charts are not yet not supported for 'ref' sources` | The `ref` source has `chart` set | Value files must come from a Git source |
| `cannot reference multiple revisions for the same repository` | Two `$ref` names point to one repository at different `targetRevision`s | Use one `ref` for that repository, or one revision |
| `cannot reference a different revision of the same repository` | The chart lives in Git, and the `ref` points to the same repository at a different commit | Use the same `targetRevision`, or move values to another repository |
| Value file not found although it exists under the ref source's `path` | `$values` is the repository root, not the `path` | Write the full path from the root |
| A Kustomize source cannot read files from the `ref` repository | `$ref` is consumed only by Helm value files and file parameters | Combine the files in Git, or use a Kustomize remote base |
| `sources.ref ... cannot contain any special characters except '_' and '-'` | Invalid `ref` name | Use letters, digits, `_` and `-` |
| `application repo ... is not permitted in project ...` for the values repository | Ref-only sources are permission-checked too | Add the values repository to `sourceRepos` |
| `Cannot sync source ... auto-sync currently set to ...` | Revision override on a source while automated sync is on | Change `targetRevision` in Git, or disable auto-sync first |
| Slow refreshes for an Application with many sources | Sources render one after another; each is a separate repo-server call | Keep to two or three sources; split unrelated workloads into separate Applications |

## Debugging

- **Which source failed.** Errors are prefixed with "failed to generate manifest for source N of M" (1-based). Name your sources so status and errors are easier to read.
- **Per-source revisions.** `argocd app get <app> -o yaml` shows `status.sync.revisions` aligned with `spec.sources`; history entries carry `revisions` and `sources`.
- **Per-source parameters and output.** `argocd app get <app> --show-params --source-name chart`; `argocd app manifests <app>` for the merged result, or with `--revisions` and `--source-positions` for specific revisions.
- **Duplicates.** Look for the `RepeatedResourceWarning` condition in `argocd app get <app>`; its message names the resource key.
- **Controller timing.** The `GetRepoObjs stats` log line carries `manifests_ms` and `time_ms` per comparison; a large `manifests_ms` points at slow sources.
- **Repo server.** `Skipping manifest generation for ref only source` is logged at debug level for ref-only sources. Value-file resolution logs `resolved value files: [...]` at info, which shows the `$ref` paths after mapping to the checkout.

## When to use multiple sources

| Situation | Use | Why |
|---|---|---|
| Upstream chart, values reviewed in your own Git repository | Multiple sources: chart plus a `ref` source | The canonical use; no chart copy |
| Upstream chart plus a handful of extra objects | Multiple sources with a Git `path` source, or Kustomize `helmCharts` | Both work; Kustomize can also patch chart output, multiple sources cannot |
| Changing fields in objects a chart renders | Chart values, or Kustomize patches ([[03 - Kustomize in Argo CD]]) | Multi-source duplicates replace whole objects |
| Deploying several unrelated components together | ApplicationSet or App of Apps ([[01 - App of Apps vs ApplicationSets]]) | Separate Applications get separate health, sync and RBAC; upstream warns against grouping with `sources` |
| Values from a Helm repository or an OCI artifact | Not supported; move values to Git | `ref` sources must be Git |
| You need one revision record for everything | A single source (an umbrella chart or a Kustomize overlay) | Multi-source keeps one revision per source |

## Sources

- `argo-cd` `docs/user-guide/multiple_sources.md` at v3.6.3
- `argo-cd` `docs/user-guide/helm.md` at v3.6.3, "Glob patterns with multiple sources"
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (multiple sources not listed as Alpha or Beta)
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSpec.Sources`, `ApplicationSource.Ref`, `ApplicationSource.Name`, `HasMultipleSources`, `GetSources`, `GetSource`, `IsRef`, `RefTarget`, `RefTargetRevisionMapping`, `SyncOperation.Revisions`, `SyncOperationResult.Revisions`, `RevisionHistory.Revisions`, `SyncStatus.Revisions`, `ApplicationConditionRepeatedResourceWarning`
- `argo-cd` `util/argo/argo.go` at v3.6.3: `GetRefSources`, `GetSyncedRefSources`, `validateSourcePermissions`, `ValidatePermissions`
- `argo-cd` `controller/state.go` at v3.6.3: `GetRepoObjs`, `evaluateRevisionChanges`, `NormalizeTargetObjects`
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `GenerateManifest`, `runRepoOperation`, `resolveReferencedSources`, `runManifestGenAsync`, `getResolvedValueFiles`, `getResolvedRefValueFile`, `getReferencedSource`
- `argo-cd` `reposerver/cache/cache.go` at v3.6.3: `NewManifestKey`, `appSourceKeyJSON`, `getRefTargetRevisionMappingForCacheKey`
- `argo-cd` `server/application/application.go` at v3.6.3: `resolveSourceRevisions`, `Rollback`
- `argo-cd` `util/webhook/webhook.go` at v3.6.3: source iteration in the refresh handler, `storePreviouslyCachedManifests`
- `argo-cd` `cmd/argocd/commands/app.go` at v3.6.3: `--source-position`, `--source-name`, `--revisions`, `--source-positions`, `--source-names`

## Key takeaways

- A non-empty `spec.sources` replaces `spec.source`; even one entry switches the Application to multi-source behaviour.
- Sources render one after another, each with its own tool, revision and cache entry; their outputs are concatenated, and a duplicate resource keeps the last copy with a `RepeatedResourceWarning`.
- `ref` names a Git source; `$name/...` works only in Helm `valueFiles` and `fileParameters`, always relative to that repository's root, with traversal blocked.
- Referenced commit SHAs are part of the Helm source's cache key, so a values commit re-renders the chart.
- One repository can be checked out at only one revision per render; the code rejects conflicting references.
- Status, history, sync and rollback carry a revision per source; the CLI addresses sources by position or `name`.
- Keep it to two or three sources; group unrelated workloads with ApplicationSets or App of Apps.

## Common misconceptions

- **"`spec.source` and `spec.sources` are merged."** `spec.source` is ignored when `spec.sources` has entries.
- **"`$values` points at the `ref` source's `path`."** It always points at the repository root.
- **"A later source patches objects from an earlier one."** It replaces them whole, and the Application shows a warning.
- **"I can keep values in a Helm repository or OCI registry and reference them."** `ref` sources are resolved and checked out with Git only, and a `ref` with `chart` is rejected.
- **"A ref-only source is ignored by Argo CD."** It is permission-checked, gets a revision in status, triggers refreshes through webhooks, and its commit is part of the referencing source's cache key.
- **"Multi-source is Beta."** It is not listed in the feature maturity table at v3.6.3.

## Self-check questions

1. An Application has `spec.source` pointing at repository A and `spec.sources` with one entry pointing at repository B. What does Argo CD deploy, and which status field holds the revision?
2. A Helm source uses `$cfg/apps/web/values.yaml`. The `cfg` source has `path: apps`. Which file does Helm read?
3. Why does a commit to the values repository cause the chart to re-render even though the chart version did not change?
4. Two sources render a ConfigMap `web-config` in namespace `web`. Which one is applied, and what does the Application show?
5. List three errors the repo server raises specifically for `$ref` usage and what each means.
6. Why can you not use an OCI artifact as the `ref` source for value files?

> [!success]- Answers
> 1. Repository B only: `spec.sources` is non-empty, so `GetSources()` returns it and `spec.source` is ignored. The revision is in `status.sync.revisions[0]`.
> 2. `apps/web/values.yaml` from the root of the `cfg` repository. `$cfg` always maps to the repository root, regardless of the source's `path`.
> 3. The repo server resolves each referenced repository's `targetRevision` to a commit SHA before the cache lookup, and those SHAs are part of the manifest cache key (`getRefTargetRevisionMappingForCacheKey` and the resolved-revisions map in `appSourceKeyJSON`). A new values commit is a new key.
> 4. The one from the later source in `spec.sources` (`NormalizeTargetObjects` keeps the last object for each key). The Application gets a `RepeatedResourceWarning` condition naming the resource.
> 5. Any three of: "source referenced "$x", which is not one of the available sources" (no `ref` with that name); "Helm charts are not yet not supported for 'ref' sources" (the `ref` source has `chart`); "cannot reference multiple revisions for the same repository" (two refs to one repository at different revisions); "cannot reference a different revision of the same repository" (the ref is the chart's own Git repository at a different commit); "sources.ref ... cannot contain any special characters" (invalid name, from `GetRefSources`).
> 6. The repo server resolves and checks out referenced sources with the Git client (`newClientResolveRevision` and `checkoutRevision` in `resolveReferencedSources` and `runManifestGenAsync`), so a non-Git `ref` cannot be resolved.

## Exercises

1. Read `runManifestGenAsync` at v3.6.3 and draw the order of lock acquisition for a Helm source in Git that references two `ref` repositories. Which locks are held while `helm template` runs?
2. Take an Application of yours that copies an upstream chart into Git. Rewrite it as a multi-source Application with a `ref` source, and list what changes in review, upgrades and caching.
3. Design a repository layout for value files used by ten Applications across three environments with multiple sources. Decide whether environment names go in the file path or in `$ARGOCD_APP_NAME`, and how to use globs and `ignoreMissingValueFiles` for optional overrides. Compare with [[05 - Repository Layouts]].
4. Predict the manifest cache behaviour when the values repository gets a commit that only touches a file the chart does not use. Then read `storePreviouslyCachedManifests` in `util/webhook/webhook.go` and explain why the webhook cannot avoid the re-render here.

## What changed in your mental model?

Before: "multiple sources" sounds like a way to put several things in one Application. After: it is mainly a way to give a Helm chart inputs from another Git repository, plus a whole-object override mechanism for a few extra resources. Each source is still rendered and cached on its own, `ref` sources only matter through Helm value files, and every place that held one revision now holds a list aligned with `spec.sources`.

## Can you explain this to a teammate?

A teammate wants to put the frontend, backend and database of a product into one Application with five sources "so they sync together". In two minutes, explain what multiple sources actually does, what they lose (separate health, separate sync, sequential rendering, one revision per source), what upstream recommends instead, and the one case where multiple sources is the right answer.

## Red-team this design

> To avoid forking charts, Ravi's team gives each tenant Application three sources: the upstream chart, a `ref` to the tenant's own values repository, and a second Git source with "fixes": full copies of chart objects edited by hand (Deployments with extra sidecars, Services with different ports). Tenants can push to their values repositories without review. The platform project has `sourceRepos: ['https://git.example.com/*']`. Automated sync with prune is on everywhere.

What can go wrong?

> [!success]- Discussion
> - **Hand-copied objects override chart output whole:** every chart upgrade silently keeps the old copies of those Deployments and Services, so new chart fields never reach the cluster, and the Applications live with permanent `RepeatedResourceWarning`s that people learn to ignore. Use chart values, or Kustomize patches on the rendered chart.
> - **Unreviewed values repositories with auto-sync:** a tenant push re-renders and deploys immediately. Values can change images, privileges and anything else the chart exposes. Require review on values repositories, or turn off auto-sync for sensitive Applications.
> - **Broad `sourceRepos`:** any repository on the Git server can be a `ref` source, so a tenant could point their chart at another team's values or at a repository they control. Scope `sourceRepos` per project.
> - **Prune plus duplicates:** if someone deletes the "fix" copy, the chart's own object becomes the desired state again; if the chart no longer renders that object at all, prune deletes it. Both are surprises at sync time.
> - **Three sources per Application at scale:** rendering is sequential, and every values commit re-renders the chart, so refresh latency and repo-server load grow with the number of tenants.

## Common interview and system-design question

*"How would you deploy third-party Helm charts with environment-specific values kept in Git, using Argo CD?"* A strong answer proposes a multi-source Application: the chart from its repository pinned per environment, and a Git `ref` source providing `$values/...` files, ideally generated per environment by an ApplicationSet. It explains that value paths are relative to the repository root, that values commits re-render the chart because referenced SHAs are in the cache key, and that webhooks on the values repository refresh the Application. It names the limits (Git-only `ref`, Helm-only consumption, one revision per repository, whole-object duplicate replacement) and the alternatives: an umbrella chart, Kustomize `helmCharts`, or rendering in CI (the continuous-integration pipeline) with the Source Hydrator (Beta). Strong candidates mention the upstream "two or three sources" guidance and per-source revisions in history.

## What to build next

Turn one copied chart in your repositories into a multi-source Application, then generate it for every environment with an ApplicationSet. Then read [[07 - Config Management Plugins]] for the case where none of the built-in tools fit.

**Next:** [[07 - Config Management Plugins]]
