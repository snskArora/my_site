#argocd #applicationset #multi-cluster #repo-layout

# List, Cluster and Git generators

> [!abstract] What you will learn
> - What a generator produces (a list of parameter maps), and how the same data looks with Go templates and with the default flat syntax.
> - The List generator: literal elements, `elementsYaml`, and its string-only rule outside Go templates.
> - The Cluster generator: which Secrets it reads, every parameter it emits, the special handling of the local cluster, `values`, `flatList`, and what wakes it up.
> - The Git directory generator: how the repo server lists directories, how include and exclude patterns are matched, and the `path` parameters.
> - The Git file generator: how files are found (legacy versus new globbing), parsed into one or many parameter sets, and flattened.
> - How the Git generators interact with the repo server's caches, the refresh annotation, credentials, project scoping and source integrity.
> - The failure modes that silently create, rename or delete Applications, and how to debug what a generator sees.

## The problem

Ravi's ApplicationSet from [[01 - ApplicationSet Controller Architecture]] lists two clusters by hand. That is fine for two, but every new cluster still needs an edit. What he wants instead is for the platform's own sources of truth to drive generation: the clusters registered in Argo CD, the directories in the add-ons repository, and per-cluster configuration files written by the teams. The three generators in this chapter read exactly those sources. They are also the three that cover most real ApplicationSets, and the three whose quirks (an unexpected local cluster, a greedy glob, a renamed directory) cause most surprises.

Every generator has the same contract: return a list of parameter maps, one per Application. The template turns each map into an Application ([[05 - ApplicationSet Templates and Go Templates]]). This chapter says precisely which keys each generator puts in those maps, so that you can write templates without guessing.

## Parameters in two syntaxes

An ApplicationSet chooses one of two template engines with `spec.goTemplate`:

- **Default (`goTemplate: false`)**: a simple `{{name}}` substitution. Parameters must be flat strings, so generators flatten nested data into dotted keys such as `path.basename` or `metadata.labels.env`, and arrays into `path[0]`.
- **Go templates (`goTemplate: true`)**: Go's `text/template` with Sprig functions. Parameters keep their structure: `{{.path.basename}}`, `{{index .metadata.labels "env"}}`, `{{index .path.segments 0}}`. The docs use this form throughout and recommend `goTemplateOptions: ["missingkey=error"]` so a missing key fails rendering instead of producing an empty string.

The same generator emits different shapes depending on that flag; the tables below show both. Each generator also accepts an inline `template` that overrides `spec.template` field by field (`mergeGeneratorTemplate` in `generator_spec_processor.go` merges the ApplicationSet template into the generator's, so the generator's fields win), and a post `selector` that filters parameter sets ([[04 - Matrix, Merge and Post Selectors]]).

## The List generator

```mermaid
flowchart LR
    E["spec.generators[].list.elements"] --> P["one parameter map per element"]
    Y["list.elementsYaml (string)"] --> P
    P --> T["template rendered per map"]
```

`ListGenerator.GenerateParams` (`applicationset/generators/list.go`) turns each entry of `elements` into one parameter map:

- With `goTemplate: true` the element is passed through unchanged, so it may contain nested maps, lists and numbers.
- With `goTemplate: false` every value must be a string, except a key named `values`, which must be a map of strings and is flattened to `values.<key>`. Anything else fails with "error parsing value as string". The docs put it as "an arbitrary list of key/value pairs (as long as the values are string values)" (`Generators-List.md`).
- `elementsYaml`, a string holding a YAML or JSON list of maps, is parsed and appended after `elements`. It exists so another generator can feed the list: in a Matrix, `elementsYaml: "{{ .key.components | toJson }}"` turns a list read from a Git file into one parameter set per item (`Generators-List.md`, "Dynamically generated elements"; Matrix itself is in [[04 - Matrix, Merge and Post Selectors]]).

The List generator has no polling interval (`GetRequeueAfter` returns `NoRequeueAfter`): its data is the ApplicationSet itself, so editing the ApplicationSet is the only change it can see. It does not check that a cluster named in an element exists; that happens later, in validation, where an unknown destination skips the Application with `ApplicationValidationError` ([[01 - ApplicationSet Controller Architecture]]). The docs are explicit that clusters "*must* already be defined within Argo CD", because the ApplicationSet controller cannot create them.

## The Cluster generator

The Cluster generator turns the clusters registered in Argo CD into parameters. Registered clusters are Secrets in the Argo CD namespace labelled `argocd.argoproj.io/secret-type: cluster` ([[01 - Cluster Management and Credentials]]).

```mermaid
flowchart TD
    S["Secrets in the Argo CD namespace, label secret-type=cluster AND generator selector"] --> M["map by data.name (duplicates collapse)"]
    M --> P["params per cluster: name, nameNormalized, server, project, metadata, values"]
    L{"selector empty AND no Secret with server https://kubernetes.default.svc?"} -->|"yes"| IC["add in-cluster params"]
    P --> F{"flatList?"}
    IC --> F
    F -->|"no"| OUT["one parameter set per cluster"]
    F -->|"yes"| ONE["one parameter set: clusters = list"]
```

### Which clusters it sees

`ClusterGenerator.getSecretsByClusterName` (`applicationset/generators/cluster.go`) adds the label requirement `argocd.argoproj.io/secret-type=cluster` to the generator's `selector` and lists matching Secrets from the controller's informer cache, *in the controller's namespace only*, even for an ApplicationSet in another namespace. The result is a map keyed by the Secret's `data.name`, so two cluster Secrets with the same name collapse into one.

The selector supports `matchLabels` and `matchExpressions` (set-based requirements such as `In` and `NotIn`, from the Kubernetes label selector model). Selection is on Secret labels only; nothing in the Secret's data can be selected on. For selection by Kubernetes version, the application controller adds the label `argocd.argoproj.io/kubernetes-version` to cluster Secrets that carry `argocd.argoproj.io/auto-label-cluster-info: "true"` (`controller/clusterinfoupdater.go`; `Generators-Cluster.md`, "Fetch clusters based on their K8s version").

### The local cluster

The cluster Argo CD runs in is a destination even when no Secret exists for it: Argo CD treats `https://kubernetes.default.svc` named `in-cluster` as built in. The Cluster generator follows suit, with a twist:

- If the generator's selector is empty (no `matchLabels` and no `matchExpressions`) and no listed Secret has `server: https://kubernetes.default.svc`, it appends a parameter set for the local cluster: `name` and `nameNormalized` `in-cluster`, `server` `https://kubernetes.default.svc`, `project` empty, and no labels or annotations.
- If the selector is non-empty, the built-in local cluster is never included, because it has no Secret and so no labels to match. To include it with a selector, create a real cluster Secret for it with labels (`Generators-Cluster.md`, "Deploying to the local cluster", describes renaming it in the UI or `argocd cluster add <context> --in-cluster`).

So `clusters: {}` means "every registered cluster plus the local one", and `clusters: {selector: {matchLabels: {env: prod}}}` means "only labelled Secrets". Forgetting this is how a production add-on ends up on the management cluster.

### Parameters

`getClusterParameters` emits, per cluster:

| Parameter (Go template) | Flat form | Value |
|---|---|---|
| `.name` | `name` | Secret `data.name` |
| `.nameNormalized` | `nameNormalized` | `name` lowercased, characters outside `[-a-z0-9.]` replaced by `-`, trimmed of leading and trailing `-` and `.`, at most 253 characters (`utils.SanitizeName`) |
| `.server` | `server` | Secret `data.server` |
| `.project` | `project` | Secret `data.project` if set (a project-scoped cluster), else empty |
| `.metadata.labels` | `metadata.labels.<key>` | All Secret labels |
| `.metadata.annotations` | `metadata.annotations.<key>` | Secret annotations, minus seven that Argo CD or kubectl own: `argocd.argoproj.io/refresh`, `refresh-timestamp`, `hydrate`, `hydrate-timestamp`, `tracking-id`, `installation-id` and `kubectl.kubernetes.io/last-applied-configuration` (`excludedClusterAnnotations`) |
| `.values.<key>` | `values.<key>` | From the generator's `values` map, each value itself rendered as a template against the parameters above |

The annotation exclusions exist because, as the code comment says, copying them into a generated Application "cause[s] loops (e.g. the cache-invalidation timestamp in argocd.argoproj.io/refresh) or leak[s] the Secret's data (last-applied-configuration)". The Secret's `config` (credentials) is never exposed.

> [!warning] `metadata.labels` and `metadata.annotations` may be absent
> In Go template mode the `labels` key exists only if the Secret has at least one label, and `annotations` only if it has at least one annotation (before filtering). The built-in local cluster has neither. With `missingkey=error`, a template or `values` entry that reads `.metadata.annotations` fails rendering for a Secret without annotations, and the whole ApplicationSet stops updating. Read from labels you select on, or guard with `hasKey`.

`values` is how one ApplicationSet gives different clusters different settings without a separate data source: `revision: '{{index .metadata.annotations "example.com/revision"}}'`. `appendTemplatedValues` (`value_interpolation.go`) renders each value against a copy of the cluster parameters only, so one value cannot reference another (its comment calls this protection against a "billion-laughs attack"). Two Cluster generators with different selectors and different `values` is the documented pattern for "staging tracks `HEAD`, production tracks `stable`" (`Generators-Cluster.md`).

### flatList

With `flatList: true`, `paramHolder.consolidate` returns a single parameter set `{clusters: [ ...every cluster's parameters... ]}`. The ApplicationSet then renders exactly one Application, typically one that receives the cluster list as Helm values (`{{- range .clusters }}`). With several flat Cluster generators you get one Application per generator.

### When it runs

The Cluster generator has no polling interval. It runs on ApplicationSet events and whenever any cluster Secret is created, updated or deleted: `clusterSecretEventHandler` requeues every ApplicationSet that contains a Cluster generator, at the top level or inside Matrix or Merge, without checking whether the selector matches ([[01 - ApplicationSet Controller Architecture]]). Adding the label `env: prod` to a cluster Secret therefore produces that cluster's Applications within one reconcile, and removing the label deletes them under the default `sync` policy.

## The Git generators

Both Git generators read a repository through the repo server: the controller never clones anything itself ([[04 - The Repo Server]]). A Git generator sets `repoURL`, `revision` (a branch, tag or commit; `HEAD` for the default branch) and either `directories` or `files`. If both are set, `directories` wins and `files` is ignored with the warning "both 'directories' and 'files' are set in the generator spec" (`generateRepoSourceParams` in `applicationset/generators/repo_path_utils.go`). Neither set fails with `ErrEmptyAppSetGenerator`.

```mermaid
sequenceDiagram
    participant C as ApplicationSet controller
    participant DB as Repository Secrets
    participant RS as Repo server
    participant G as Git server
    C->>C: project = template project, or empty if templated
    C->>DB: GetRepository(repoURL, project)
    C->>RS: GetGitDirectories or GetGitFiles(repo, revision, pattern, noRevisionCache, sourceIntegrity)
    RS->>G: ls-remote, unless revision cache hit
    RS->>RS: cache hit for (repo, commit[, pattern])?
    alt cache miss
        RS->>G: fetch and checkout commit
        RS->>RS: verify source integrity, walk tree or list files
    end
    RS-->>C: directory paths, or file paths with contents
    C->>C: filter, build parameters
```

### Credentials, project and integrity

`generateRepoSourceParams` decides three inputs before calling the repo server:

- **Project.** `resolveProjectName` uses the template's `spec.project`, or an empty string if it contains `{{`. `services.Repos.GetDirectories` and `GetFiles` call `db.GetRepository(repoURL, project)`, so a project-scoped repository Secret is used only when the project is fixed in the template. The Git generator docs say an ApplicationSet with a templated `project` "must only use 'non-scoped' repositories" ([[08 - Private Repositories and Credential Templates]]).
- **Source integrity.** `GitGenerator.resolveSourceIntegrity` reads the AppProject named in the template (from the controller namespace) and passes `EffectiveSourceIntegrity()` to the repo server, which verifies GnuPG signatures on the commit before listing anything ([[04 - Git as the Source of Truth]]). With a templated project it logs "Cannot enforce eventual source integrity, app project name is templated" and skips verification; the docs list "Git generator does not support Signature Verification For ApplicationSets with a templated `project` field". If the named project does not exist, generation fails with "error getting project".
- **Revision cache.** `noRevisionCache` is `appSet.RefreshRequired()`, true while the `argocd.argoproj.io/application-set-refresh` annotation is present. That is what the docs mean by "This annotation forces the Git provider to resolve Git references directly, bypassing the Revision Cache". The webhook handler sets the same annotation, so webhook-triggered reconciles also resolve the branch freshly ([[03 - SCM Provider, Pull Request and Other Generators]]).

### Caches and freshness

The repo server resolves `revision` to a commit through its revision cache (`git-refs|<repo>` in Redis, 3 minutes by default or `timeout.reconciliation` when that is set in `argocd-cm`, [[12 - Reconciliation Timing and Webhooks]]), then looks up the listing by commit: `gitdirs|…` keyed by repository and commit, `gitfiles|…` keyed by repository, commit and pattern, both kept 24 hours ([[07 - Redis and the Caching Layers]]). Only on a miss does it lock the repository, check out the commit and walk it. Because the listings are keyed by commit, they never go stale; only branch resolution can. The docs warn that when the revision cache expiration exceeds the generator's polling interval, "the Git generator might not see files or directories from new commits until the previous cache entry expires" (`Generators-Git.md`, "Git Polling Interval").

The Git generator's polling interval is `requeueAfterSeconds`, default 3 minutes (`DefaultRequeueAfter`, overridable globally with `applicationsetcontroller.requeue.after`). A new directory therefore appears after up to one poll interval plus the revision cache window, unless a webhook or the refresh annotation triggers a fresh reconcile.

### The directory generator

`GetGitDirectories` in `reposerver/repository/repository.go` walks the checked-out tree (`walkDirectoryTree` in `reposerver/repository/utils.go`) and returns every directory path relative to the repository root, recursively, excluding the root itself. Directories whose name starts with `.` are skipped together with everything below them, unless the repo server runs with `--include-hidden-directories` (`ARGOCD_REPO_SERVER_INCLUDE_HIDDEN_DIRECTORIES`). Files are never returned.

The controller then filters that list with `filterPaths`: each path is tested against every entry of `directories` with Go's `path.Match`, in which `*` matches any run of characters *except* `/`, `?` one character, and `[...]` a character class. A path is kept if it matches at least one include entry and no `exclude: true` entry. Order does not matter, and "exclude rules take precedence over include rules" (`Generators-Git.md`). Patterns are matched literally against relative paths, so `apps/*` matches `apps/guestbook` but not `apps/guestbook/base`, and a leading `/` never matches. `path: '*'` selects every top-level directory ("Root Of Git Repo").

For each kept path, `buildPathParameters` emits:

| Go template | Flat form | Example for `apps/guestbook-v2` |
|---|---|---|
| `.path.path` | `path` | `apps/guestbook-v2` |
| `.path.basename` | `path.basename` | `guestbook-v2` |
| `.path.basenameNormalized` | `path.basenameNormalized` | `guestbook-v2` (sanitized like `nameNormalized`) |
| `.path.segments` (list) | `path[0]`, `path[1]`, … | `apps`, `guestbook-v2` |
| `.values.<key>` | `values.<key>` | From `values`, rendered against the path parameters |

With `pathParamPrefix: infra`, the keys move under `.infra.path…` (flat: `infra.path…`), which the docs say is needed when both children of a Matrix are Git generators, so their parameters do not collide.

### The file generator

The file generator reads configuration files and turns their contents into parameters. Each `files[].path` is a pattern sent to the repo server's `GetGitFiles`, which returns every matching file *with its contents*. Exclusions are handled by the controller in `generateRepoSourceFileParams`: it fetches each include pattern, then fetches each `exclude: true` pattern and deletes those paths, then sorts the remaining paths.

How a pattern matches depends on a controller flag:

| Mode | Implementation | `*` crosses `/`? | Example `cluster-config/*/config.json` also matches |
|---|---|---|---|
| Legacy (default) | `git ls-files --full-name -z -- <pattern>` (`nativeGitClient.LsFiles` in `util/git/client.go`) | Yes, Git pathspec globbing | `cluster-config/a/b/config.json` |
| New globbing (`applicationsetcontroller.enable.new.git.file.globbing: "true"`) | `doublestar.FilepathGlob` on the checkout; symlinks resolving outside the repository are dropped with "Absolute path for ... is outside of repository, ignoring it" | No; use `**` for recursion | Nothing deeper |

The docs call the default "very greedy": `cluster-charts/*/*/values.yaml` also picks up a subchart's `values.yaml`, and `some-path/*.yaml` returns YAML files "in any directory at any level" (`Generators-Git-File-Globbing.md`). New globbing is off by default "since some users may rely on the old behavior", and the docs note "the default may change in the future".

`parseFileParams` parses each file as YAML (JSON is valid YAML). A file holding one object yields one parameter set; a file holding a list of objects yields one parameter set per element; an empty file yields one set with only the path parameters. With Go templates the object is copied in as is; with the flat syntax it is flattened with dots (`aws.region`) and every leaf becomes a string. Then path parameters are added, describing the file's *directory*:

| Go template | Flat form | Example for `cluster-config/prod/eu/config.json` |
|---|---|---|
| `.path.path` | `path` | `cluster-config/prod/eu` |
| `.path.basename` | `path.basename` | `eu` |
| `.path.filename` | `path.filename` | `config.json` |
| `.path.basenameNormalized`, `.path.filenameNormalized` | same, flat | sanitized forms |
| `.path.segments` | `path[n]` | `cluster-config`, `prod`, `eu` |
| `.values.<key>` | `values.<key>` | From `values` |

Path parameters are written after the file's own keys, so a file that defines a top-level `path` key loses it to the generator's `path`.

> [!warning] Files are data a tenant controls
> Every key in a file generator's files becomes a template parameter. If the template uses them for `destination`, `project` or Helm values, whoever can write to that repository decides where and what is deployed. Keep `project` fixed and constrain destinations with the AppProject; the full analysis is in [[08 - ApplicationSet Security]].

## Example

Ravi builds three ApplicationSets for his fleet:

1. Platform add-ons on every production cluster, chosen by label, each cluster pinned to the add-on revision in a label on its Secret.
2. One Application per directory under `apps/` in the shared apps repository, except anything under `apps/experimental-*`.
3. One Application per team configuration file, read with new globbing enabled so that only files exactly two levels down count.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: prod-addons
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - clusters:
        selector:
          matchLabels:
            env: prod
          matchExpressions:
            - key: example.com/addons
              operator: NotIn
              values: ["disabled"]
        values:
          revision: '{{ index .metadata.labels "example.com/addons-revision" | default "main" }}'
  template:
    metadata:
      name: 'addons-{{.nameNormalized}}'
      finalizers:
        - resources-finalizer.argocd.argoproj.io
    spec:
      project: platform
      source:
        repoURL: https://git.example.com/platform/addons.git
        targetRevision: '{{.values.revision}}'
        path: base
      destination:
        server: '{{.server}}'
        namespace: platform-addons
      syncPolicy:
        automated:
          prune: true
        syncOptions:
          - CreateNamespace=true
---
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: shared-apps
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - git:
        repoURL: https://git.example.com/platform/apps.git
        revision: main
        requeueAfterSeconds: 300
        directories:
          - path: apps/*
          - path: apps/experimental-*
            exclude: true
  template:
    metadata:
      name: '{{.path.basenameNormalized}}'
      annotations:
        argocd.argoproj.io/manifest-generate-paths: .
    spec:
      project: shared
      source:
        repoURL: https://git.example.com/platform/apps.git
        targetRevision: main
        path: '{{.path.path}}'
      destination:
        name: in-cluster
        namespace: '{{.path.basenameNormalized}}'
---
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: team-configs
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - git:
        repoURL: https://git.example.com/platform/team-config.git
        revision: main
        files:
          - path: teams/*/config.yaml
  template:
    metadata:
      name: '{{.team}}-{{.path.basename}}'
    spec:
      project: teams
      source:
        repoURL: '{{.repo}}'
        targetRevision: '{{.revision}}'
        path: deploy
      destination:
        name: '{{.cluster}}'
        namespace: '{{.team}}'
```

The team file `teams/payments/config.yaml` contains `team: payments`, `repo: https://git.example.com/payments/deploy.git`, `revision: v1.4.0` and `cluster: prod`.

What happens, by the mechanisms above:

- **`prod-addons`.** Secrets labelled `env=prod` and not labelled `example.com/addons=disabled` each yield one Application. Because the selector is non-empty, the local cluster is excluded even if it would match. A Secret labelled `example.com/addons-revision: v2.1.0` deploys that tag; the others fall back to `main` through Sprig's `default`. The revision is read from a label rather than an annotation on purpose: every selected Secret has labels, so `.metadata.labels` always exists, whereas `.metadata.annotations` exists only on Secrets that have annotations (next table note). Labelling a new cluster `env=prod` triggers a reconcile through the cluster Secret watch, and its Application appears without any polling.
- **`shared-apps`.** The repo server lists every directory; `apps/guestbook` and `apps/payments` match `apps/*`, `apps/guestbook/base` does not (`*` stops at `/`), and `apps/experimental-cache` is excluded. A new directory appears within 5 minutes plus the revision cache window, or immediately with a webhook. Renaming `apps/guestbook` to `apps/guest-book` deletes the old Application and creates a new one under the default `sync` policy. `manifest-generate-paths` keeps monorepo commits from regenerating every app ([[05 - Manifest Generation at Scale]]).
- **`team-configs`.** With legacy globbing, `teams/*/config.yaml` would also match `teams/payments/old/config.yaml`; with new globbing enabled in `argocd-cmd-params-cm` (and the controller restarted) only direct children match. Each file yields one Application named `payments-payments`. The template reads `repo` and `cluster` from a file that the payments team writes, so the AppProject `teams` must restrict `sourceRepos` and `destinations`; the project itself is fixed.

> [!info] Built from `docs/operator-manual/applicationset/Generators-List.md`, `Generators-Cluster.md`, `Generators-Git.md` and `Generators-Git-File-Globbing.md` at v3.6.3 and the code paths in Under the hood. The three ApplicationSets were validated against the CRD at v3.6.3 by this book's checker; outcomes are derived from the code, not from a captured run.

## Under the hood

List, in `applicationset/generators/list.go`:

1. `ListGenerator.GenerateParams` unmarshals each `elements[i]` JSON value; Go template mode returns it unchanged, flat mode requires string values and flattens `values`.
2. `elementsYaml` is unmarshalled with `sigs.k8s.io/yaml` and appended.
3. `GetRequeueAfter` returns `NoRequeueAfter`.

Cluster, in `applicationset/generators/cluster.go`:

1. `GenerateParams` computes `ignoreLocalClusters` from the selector, then `getSecretsByClusterName` (`metav1.AddLabelToSelector` with `secret-type=cluster`, `client.InNamespace(g.namespace)`, map by `data.name`).
2. `getClusterParameters` for each Secret, with `clusterAnnotationParams` filtering `excludedClusterAnnotations`, then `appendTemplatedValues` (`value_interpolation.go`).
3. The local cluster block uses `utils.SecretsContainInClusterCredentials` (`applicationset/utils/clusterUtils.go`) and the constants `KubernetesInClusterName` and `KubernetesInternalAPIServerAddr` (`pkg/apis/application/v1alpha1/application_defaults.go`).
4. `paramHolder.consolidate` implements `flatList`. `GetRequeueAfter` returns `NoRequeueAfter`.

Git, in `applicationset/generators/git.go` and `repo_path_utils.go`:

1. `GitGenerator.GenerateParams` converts `directories` and `files` into `pathPattern` lists and calls `generateRepoSourceParams`, shared with the OCI generator.
2. `generateRepoSourceParams`: `noRevisionCache := appSet.RefreshRequired()`, `resolveSourceIntegrity`, `resolveProjectName`, then directory or file mode.
3. Directory mode: `generateRepoSourceDirectoryParams` calls `listDirectories`, logs "applications result from the repo service" with `allPaths` and `total`, filters with `filterPaths`, builds parameters with `generateParamsFromPaths` and `buildPathParameters`.
4. File mode: `generateRepoSourceFileParams` collects include and exclude results from `getFiles`, sorts paths, and calls `parseFileParams` per file.
5. `services.argoCDService.GetDirectories` and `GetFiles` (`applicationset/services/repo_service.go`) resolve the repository with credentials and call the repo server's `GetGitDirectories` or `GetGitFiles` with `NoRevisionCache`, `SourceIntegrity` and, for files, `NewGitFileGlobbingEnabled`.
6. In the repo server (`reposerver/repository/repository.go`): `newClientResolveRevision` with `git.WithCache(s.cache, !noRevisionCache)`; `s.cache.GetGitDirectories` or `GetGitFiles`; on a miss `repoLock.Lock` with `checkoutRevision`, `sourceintegrity.VerifyGit`, `walkDirectoryTree` or `gitClient.LsFiles`, then `SetGitDirectories` or `SetGitFiles`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| An add-on lands on the management cluster | `clusters: {}` with an empty selector includes the local `in-cluster` | Use a label selector; register the local cluster as a labelled Secret if you want it selectively |
| A labelled local cluster is not selected | The built-in local cluster has no Secret, so no labels | Create a cluster Secret for `https://kubernetes.default.svc` with labels |
| Two clusters produce one Application | Two cluster Secrets share `data.name`; the map keeps one | Make cluster names unique |
| Removing a label from a cluster Secret deletes that cluster's Applications | The generator no longer emits it; default `sync` policy deletes | Intended; use policy or `preserveResourcesOnDeletion` if that is dangerous ([[06 - Controlling Resource Modification and Deletion]]) |
| `error parsing value as string` | List element value is a number, boolean or nested map with `goTemplate: false` | Quote values, or switch to Go templates |
| Directory pattern matches nothing | Pattern starts with `/`, or targets a hidden directory, or expects `*` to cross `/` | Use relative paths, one `*` per level, or `--include-hidden-directories` on the repo server |
| File generator picks up nested files (subcharts, old copies) | Legacy globbing: `*` crosses `/` | Enable new globbing or add `exclude: true` patterns |
| Enabling new globbing makes Applications disappear | Patterns that relied on greedy `*` now match fewer files, and the missing parameter sets are deleted | Rewrite patterns with `**` before switching, preview with `argocd appset generate` |
| Renaming a directory or config file deletes and recreates the Application | Application names derive from paths | Treat renames as deletions; protect with policy and the resources finalizer choice |
| New directories take minutes to appear | Polling interval (3 minutes) plus the repo server's revision cache | ApplicationSet webhook, or the refresh annotation |
| `error getting project <name>` | The template's fixed `project` does not exist (the Git generator reads it for source integrity) | Create the AppProject first |
| Private repository fails only for templated-project ApplicationSets | Project-scoped repository credentials are not used when `project` is templated | Use an unscoped repository Secret, or fix the project |
| Generation fails with a signature error | The project's source integrity policy rejects the commit | Sign the commit or fix the policy ([[04 - Git as the Source of Truth]]) |
| `unable to process file '...' from repository` | A matched file is not valid YAML or JSON | Fix or exclude the file; until then nothing in that ApplicationSet is updated |

## Debugging

- **Preview the parameters:** `argocd appset generate addons.yaml` renders the Applications through the API server, including Git listings, without writing anything ([[01 - ApplicationSet Controller Architecture]]).
- **What the Git generator saw:** the controller logs `applications result from the repo service` with `allPaths`, `total`, `repoURL` and `revision` for every directory generation. For files, raise the log level to debug and look for the rendered Applications logged with `apps from generator`.
- **Force fresh branch resolution:** `kubectl -n argocd annotate applicationset shared-apps argocd.argoproj.io/application-set-refresh=true`.
- **Repo server side:** debug logs `cache hit for repo: ... revision: ...` versus `listed N git files from ...` or `found N git paths from ...` show whether a listing came from the cache. Repo server metrics `argocd_git_request_total{request_type}` count `ls-remote` and `fetch` calls ([[04 - The Repo Server]]).
- **Which clusters match:** `kubectl -n argocd get secrets -l argocd.argoproj.io/secret-type=cluster,env=prod --show-labels`. Remember the built-in local cluster is not a Secret.
- **Errors:** `kubectl -n argocd get applicationset shared-apps -o jsonpath='{.status.conditions}'`; generator failures appear as `ErrorOccurred` with reason `ApplicationGenerationFromParamsError` and messages such as `error generating params from git: error getting directories from git: ...`.

## When to use which generator

| Data source you already maintain | Generator | Watch out for |
|---|---|---|
| A short, stable list typed into the ApplicationSet | List | No discovery; edits go through the ApplicationSet |
| A list produced by another generator (a file in Git) | List with `elementsYaml` inside a Matrix | Two-level nesting limit ([[04 - Matrix, Merge and Post Selectors]]) |
| The clusters registered in Argo CD, chosen by label | Cluster | The local cluster with empty selectors; label changes delete |
| One Application per cluster, data per cluster | Cluster with `values` from annotations, or Cluster in a Matrix with a Git file generator | Annotations are free text; validate them |
| One Application for all clusters together | Cluster with `flatList` | One Application, not one per cluster |
| One Application per directory in a repository | Git directory | Renames delete; `*` does not cross `/` |
| Per-app or per-cluster settings written by teams | Git file | Greedy legacy globbing; file contents are tenant-controlled input |
| Directories or files inside an OCI artifact instead of Git | OCI generator ([[03 - SCM Provider, Pull Request and Other Generators]]) | |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Generators-List.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Cluster.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Git.md` at v3.6.3 (warning on templated `project`, directories, exclude precedence, root of repo, files, polling interval, refresh annotation, repository credentials)
- `argo-cd` `docs/operator-manual/applicationset/Generators-Git-File-Globbing.md` at v3.6.3
- `argo-cd` `applicationset/generators/list.go`, `cluster.go`, `git.go`, `repo_path_utils.go`, `value_interpolation.go`, `generator_spec_processor.go`, `interface.go` at v3.6.3
- `argo-cd` `applicationset/services/repo_service.go` at v3.6.3
- `argo-cd` `applicationset/utils/clusterUtils.go` and `template_functions.go` (`SanitizeName`) at v3.6.3
- `argo-cd` `applicationset/controllers/clustereventhandler.go` at v3.6.3
- `argo-cd` `reposerver/repository/repository.go` (`GetGitFiles`, `GetGitDirectories`) and `reposerver/repository/utils.go` (`walkDirectoryTree`) at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go` at v3.6.3 (`--include-hidden-directories`)
- `argo-cd` `util/git/client.go` at v3.6.3 (`LsFiles`)
- `argo-cd` `controller/clusterinfoupdater.go` and `common/common.go` at v3.6.3 (`auto-label-cluster-info`, `kubernetes-version`)
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` and `application_defaults.go` at v3.6.3
- Go standard library `path.Match` documentation (pattern syntax), https://pkg.go.dev/path#Match (read 2026-11-30)

## Key takeaways

- A generator returns a list of parameter maps; Go templates keep their structure, the default syntax flattens them into dotted string keys.
- List: literal elements, string values only without Go templates, `elementsYaml` for lists fed by other generators, no polling.
- Cluster: labelled Secrets in the Argo CD namespace, keyed by name; the built-in local cluster is added only when the selector is empty; parameters are name, normalized name, server, project, labels, filtered annotations and templated `values`; woken by any cluster Secret change.
- Git directory: the repo server walks every non-hidden directory; `path.Match` patterns with exclude precedence; `*` stops at `/`.
- Git file: patterns go to the repo server; legacy globbing is greedy, new globbing (opt-in) is not; each file yields one or many parameter sets plus directory-based path parameters.
- Git generators use project-scoped credentials and source integrity only when `project` is fixed, poll every 3 minutes, and bypass the revision cache only while the refresh annotation is set.

## Common misconceptions

- **"`clusters: {}` means remote clusters."** It includes the local cluster unless a Secret for it exists or a selector is set.
- **"I can select clusters by server URL or by data in the Secret."** The selector matches Secret labels only.
- **"`apps/*` matches every directory below `apps`."** `path.Match` `*` does not cross `/`; only direct children match.
- **"`teams/*/config.yaml` matches only direct children."** Not with legacy globbing, which is the default.
- **"The Git generator clones the repository in the ApplicationSet controller."** The repo server does all Git work and caches listings by commit.
- **"New commits show up as soon as the poll runs."** The poll may still resolve the branch from the revision cache.

## Self-check questions

1. An ApplicationSet uses `clusters: {}` on an instance with two registered remote clusters and no Secret for the local cluster. How many Applications does it generate, and why?
2. Which annotations on a cluster Secret are not available as parameters, and why does the code exclude them?
3. With `goTemplate: false`, a List element contains `replicas: 3`. What happens?
4. A directory generator has `path: apps/*` and `path: apps/legacy` with `exclude: true`, in that order. Is `apps/legacy` generated? What about `apps/legacy/v1`?
5. A file generator with default settings uses `envs/*/values.yaml`. Which of `envs/prod/values.yaml`, `envs/prod/charts/redis/values.yaml` and `envs/values.yaml` match?
6. An ApplicationSet's `project` is `'{{.path.basename}}'`. Which repository credentials can its Git generator use, and is source integrity enforced?
7. Why can a brand-new directory take longer than `requeueAfterSeconds` to appear, and what removes that delay?

> [!success]- Answers
> 1. Three: one per remote cluster Secret, plus the local cluster, because the selector is empty and no Secret has `server: https://kubernetes.default.svc`.
> 2. `argocd.argoproj.io/refresh`, `refresh-timestamp`, `hydrate`, `hydrate-timestamp`, `tracking-id`, `installation-id` and `kubectl.kubernetes.io/last-applied-configuration`. Copying the refresh or hydrate triggers into generated Applications would make them refresh in a loop, and last-applied-configuration contains the Secret's data, so exposing it would leak credentials.
> 3. Generation fails with "error parsing value as string"; with the default syntax every value must be a string (only `values` may be a map of strings). Quote it or use Go templates.
> 4. `apps/legacy` is not generated: exclude wins regardless of order. `apps/legacy/v1` is not generated either, but because `apps/*` does not match it (`*` stops at `/`), not because of the exclude.
> 5. With legacy globbing (Git pathspec, `*` crosses `/`): `envs/prod/values.yaml` and `envs/prod/charts/redis/values.yaml`. `envs/values.yaml` does not match because the pattern requires a directory between `envs/` and `values.yaml`. With new globbing only `envs/prod/values.yaml`.
> 6. Only unscoped repository Secrets, because `resolveProjectName` returns an empty project for templated values; source integrity is skipped ("Cannot enforce eventual source integrity, app project name is templated").
> 7. The poll may resolve the branch from the repo server's revision cache (3 minutes by default, or `timeout.reconciliation`), so the old commit's listing is returned. The refresh annotation, set by a user or by the ApplicationSet webhook, makes the generator pass `noRevisionCache` and resolve the branch freshly.

## Exercises

1. Read `ClusterGenerator.GenerateParams` and `getClusterParameters` and write down the exact parameter map for a cluster Secret with `name: Prod_EU`, label `env: prod` and annotation `argocd.argoproj.io/refresh: normal`, once with Go templates and once without.
2. Design a repository layout and a Git file generator for 30 clusters where each cluster's file lists the add-ons it should run. Decide between legacy and new globbing and justify the patterns.
3. Read `filterPaths` and `path.Match`. Write three directory patterns that a reader would expect to work but that match nothing, and explain each.
4. Predict what happens to the Applications of `team-configs` in the Example if someone commits an invalid YAML file under `teams/broken/config.yaml`. Which Applications are created, updated or deleted? (Hint: [[01 - ApplicationSet Controller Architecture]], reconcile step 4.)
5. Compare the freshness of a new directory with the Git generator at defaults, with `requeueAfterSeconds: 60`, and with a webhook. Include the revision cache in your reasoning.

## What changed in your mental model?

Before: generators "find things" and the template uses them. After: each generator is a precise function from a data source to parameter maps. The Cluster generator reads labelled Secrets in one namespace and silently adds the local cluster when unfiltered; the Git generators delegate all Git work to the repo server, whose commit-keyed caches make listings exact but whose revision cache makes branch resolution lag; directory patterns are `path.Match` and file patterns are greedy Git pathspecs unless you opt in to doublestar. Knowing the exact keys and matching rules is what lets you predict which Applications will appear, change name or disappear.

## Can you explain this to a teammate?

A teammate added a cluster called `mgmt` to a `clusters: {}` ApplicationSet's fleet and is surprised the add-ons also landed on the Argo CD cluster itself, and another teammate's file generator is deploying a Helm subchart's `values.yaml` as an app. In two minutes, explain the local-cluster rule, the legacy globbing rule, and the safest fix for each.

## Red-team this design

> A platform team lets every developer push to `platform/team-config`. One ApplicationSet uses a Git file generator on `teams/*.yaml` with default globbing; the template takes `project`, `destination.name`, `source.repoURL` and Helm values from the file. A second ApplicationSet deploys monitoring with `clusters: {}` to "all clusters". The team plans to enable new globbing next quarter "as a harmless cleanup", and relies on the 3-minute poll for everything.

What can go wrong?

> [!success]- Discussion
> - **Templated `project` from tenant files:** any developer can name a privileged project and deploy anywhere that project allows. The docs require the source of truth to be admin-controlled when `project` is templated; fix the project per ApplicationSet and constrain destinations and repositories in it ([[08 - ApplicationSet Security]]).
> - **Templated credentials scope:** with a templated project, only unscoped repository credentials work, which pushes teams to register broad unscoped credentials. Source integrity is also skipped.
> - **Greedy globbing:** `teams/*.yaml` with legacy globbing matches YAML files at any depth, including copies, examples or test fixtures in subdirectories, each becoming an Application.
> - **"Harmless" switch to new globbing:** patterns that matched deep files now match fewer; under the default `sync` policy the missing Applications are deleted, cascading to their resources if they carry the resources finalizer. Preview with `argocd appset generate`, and switch with a non-deleting policy first.
> - **`clusters: {}`:** includes the local cluster, so monitoring meant for workload clusters also runs on the management cluster, possibly with cluster-wide permissions there.
> - **Polling only:** new files take minutes to appear, plus the revision cache. Configure the ApplicationSet webhook with a secret.

## Common interview and system-design question

*"How would you automatically deploy a set of add-ons to every new cluster, with per-cluster configuration, using Argo CD?"* A strong answer registers clusters as Secrets with labels (env, region, add-on tier), uses an ApplicationSet with a Cluster generator selecting by label (noting that an empty selector includes the local cluster), takes per-cluster values from Secret annotations through `values` or combines the Cluster generator with a Git file generator in a Matrix for richer configuration, fixes `project` and restricts destinations in the AppProject, and explains that cluster Secret changes trigger reconciliation immediately while Git changes are polled every 3 minutes unless a webhook is configured. Strong candidates mention the revision cache, `nameNormalized` for invalid characters, the greedy default file globbing, and that removing a label deletes the cluster's Applications under the default policy.

## What to build next

Label two of your cluster Secrets and write a Cluster generator that selects one of them; confirm with `argocd appset generate` that the local cluster is excluded. Then point a Git directory generator at a repository with nested directories and predict, before generating, exactly which paths match. Next, the generators that talk to SCM APIs, plugins and other resources: [[03 - SCM Provider, Pull Request and Other Generators]].

**Next:** [[03 - SCM Provider, Pull Request and Other Generators]]
