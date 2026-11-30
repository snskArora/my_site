#argocd #repo-server #manifests #scaling

# The repo server

> [!abstract] What you will learn
> - What `argocd-repo-server` owns: turning a source (Git, Helm or OCI) at a revision into plain Kubernetes manifests, and nothing else.
> - How a `GenerateManifest` call runs from start to finish: revision resolution, the cache check, the parallelism limit, the repository lock, checkout, generation and the cache write.
> - What the manifest cache key is made of, how long each cache lives, and why the defaults are 24 hours, 3 minutes and 10 seconds.
> - How the per-repository lock decides whether two applications in the same repository can render at the same time, and why some Kustomize settings serialise a monorepo.
> - How manifest generation errors are cached and paused, and how `argocd.argoproj.io/manifest-generate-paths` lets a new commit reuse old manifests.
> - The isolation the repo server applies to untrusted repository content: randomised directories, permission flipping, symlink checks, size limits and exec timeouts.
> - How to read its logs and metrics when manifests are slow, stale or failing.

## The problem

Argo CD compares what is in Git with what is in the cluster. "What is in Git" is rarely a list of finished YAML files. It is a Helm chart with values, a Kustomize overlay, a Jsonnet program, or a script behind a Config Management Plugin (CMP, a sidecar that runs any tool you like to produce manifests). Something has to clone the repository, check out the right commit, run the right tool with the right inputs, and hand back plain manifests. That work is slow (seconds per application), it runs third-party binaries on content that tenants control, and it is requested over and over for the same commit by every refresh of every application.

`argocd-repo-server` is the component that does this. It is a stateless gRPC service (gRPC is a remote procedure call protocol over HTTP/2) that the application controller, the API server, the ApplicationSet controller and the source hydrator call. It never writes to a cluster, and it never decides whether anything is in sync. It answers one question: "given this source at this revision, what are the manifests?" Because it is asked that question thousands of times an hour, most of its code is about not doing the work twice: caching answers in Redis, sharing one clone per repository, and letting requests for the same commit run side by side.

[[01 - Argo CD Architecture Overview]] places the repo server among the other components. This chapter opens it up. How each tool renders (Helm, Kustomize, plugins) is covered in the [[01 - Application Sources and Tool Detection]] sub-module; what the cached bytes look like in Redis is in [[07 - Redis and the Caching Layers]].

## What the repo server owns

The gRPC service is defined in `reposerver/repository/repository.proto` and implemented by `Service` in `reposerver/repository/repository.go`. The calls and their main callers at v3.6.3:

| RPC | Called by | Purpose |
|---|---|---|
| `GenerateManifest` | Application controller (`controller/state.go`, `GetRepoObjs`), API server (`server/application/application.go`) | Render one source at one revision |
| `GenerateManifestWithFiles` | API server | Render manifests from files streamed by the client (local diff and sync from the CLI) |
| `UpdateRevisionForPaths` | Application controller (`evaluateRevisionChanges`) | Decide whether a new commit touched the paths an application cares about; if not, move the cached manifests to the new commit |
| `ResolveRevision` | API server, controller (source hydrator path) | Turn a branch, tag or version constraint into a commit SHA (SHA, the 40-character hash that names a Git commit) |
| `GetAppDetails` | API server | Parameters and values files shown in the UI |
| `GetRevisionMetadata` | API server, source hydrator | Author, date and message of a commit |
| `GetGitFiles`, `GetGitDirectories` | ApplicationSet controller (`applicationset/services/repo_service.go`) | Git file and directory generators |
| `ListRefs`, `ListApps`, `TestRepository`, `GetHelmCharts`, `ListOCITags`, `GetOciFiles`, `GetOciDirectories`, `GetOCIMetadata`, `GetRevisionChartDetails`, `ListPlugins` | API server and others | Repository browsing and connection tests |

Two things the repo server does not own are worth stating early. It does not store credentials: each request carries the `Repository` object, including its secrets, and the repo server uses them for that call (where they come from is in [[08 - Private Repositories and Credential Templates]]). And it does not authorise anything: whether a project may use a repository is checked by the caller before the call. The repo server trusts whoever can reach its port, which is why network access to it matters (see "Isolation" below).

## The life of a GenerateManifest call

```mermaid
sequenceDiagram
    participant C as "Application controller"
    participant R as "Repo server"
    participant X as "Redis"
    participant G as "Git server"
    C->>R: "GenerateManifest(repo, source, revision)"
    R->>X: "get git-refs|repo (3 min TTL)"
    alt "refs not cached"
        R->>G: "ls-remote"
        R->>X: "set git-refs|repo"
    end
    Note over R: "revision resolved to commit SHA"
    R->>X: "get mfst|... key"
    alt "cache hit"
        X-->>R: "cached manifests or cached error"
        R-->>C: "ManifestResponse"
    else "cache miss"
        Note over R: "parallelism semaphore, then repository lock"
        R->>G: "fetch (only if commit not present locally)"
        Note over R: "checkout, symlink check, second cache check"
        Note over R: "run helm, kustomize, jsonnet or plugin"
        R->>X: "set mfst|... key (24 h TTL)"
        R-->>C: "ManifestResponse"
    end
```

The order matters, and it is the order `runRepoOperation` in `reposerver/repository/repository.go` runs in:

1. **Resolve the revision.** `targetRevision` may be `HEAD`, a branch, a tag, a semantic-version constraint or a SHA. For Git, `newClientResolveRevision` calls `LsRemote` on the Git client (`util/git/client.go`). A full 40-character SHA is returned as is without contacting the server. Anything else needs the list of remote references, which comes from the `git-refs|<repo>` Redis key if present, or from an in-memory `ls-remote` against the server otherwise. For Helm repositories, `newHelmClientResolveRevision` reads the chart index (or the OCI tags) and picks the highest version matching the constraint; a plain version string is used as is. OCI sources resolve to a digest.
2. **Check the cache.** With the resolved revision in hand, `getManifestCacheEntry` builds the manifest cache key and reads Redis. A hit returns immediately. No clone, no lock, no tool runs.
3. **Wait for a slot.** If `--parallelismlimit` is set, the request acquires a weighted semaphore. The wait is recorded in `argocd_repo_parallelism_wait_duration_seconds`.
4. **Take the repository lock and check out.** For Git sources the request takes the per-clone lock (next section) and, inside it, fetches only if the commit is not already present locally, checks it out with `git checkout --force`, and runs `git clean -ffdx` when a clean is required.
5. **Check for escaping symlinks.** Unless `--allow-oob-symlinks` is set, the checked-out tree is scanned for symlinks pointing outside it.
6. **Check the cache again.** The request may have waited a long time for the lock; another request for the same commit may have filled the cache meanwhile. The code calls this "double-check locking".
7. **Generate.** `runManifestGenAsync` calls `GenerateManifests`, which detects the tool (`GetAppSourceType`), runs it, injects the tracking label or annotation into every object that is not a CRD (CRD, CustomResourceDefinition, the object that adds a new resource type to Kubernetes), and marshals each object to JSON.
8. **Write the cache.** Success writes the manifests; failure writes or updates an error entry (see "Error caching").

For Helm charts from a Helm repository and for OCI artifacts, steps 4 and 5 are replaced by "download and extract the chart or image into a randomised directory", and there is no repository lock, because each extraction gets its own directory.

## Revision resolution and the refs cache

Resolving `main` to a SHA means listing every branch and tag on the remote. For a monorepo with tens of thousands of tags, that list is large, and every application on every refresh needs it. The repo server therefore caches the remote reference list in Redis under `git-refs|<repo URL>` for the revision cache expiration (`--revision-cache-expiration`, default 3 minutes, read from `ARGOCD_RECONCILIATION_TIMEOUT`, which the stock manifests fill from `timeout.reconciliation` in `argocd-cm`).

When many requests for the same repository arrive together and the key is empty, they would all run `ls-remote` at once. `GetOrLockGitReferences` in `reposerver/cache/cache.go` prevents that: the first request writes a lock value into the key with "set if not exists" semantics and a TTL (TTL, time to live, how long Redis keeps a key) of `--revision-cache-lock-timeout` (default 10 seconds). Others see the lock and poll once a second until the real list appears or the lock times out, then fall back to doing the call themselves. Setting the lock timeout to 0 disables this coordination.

Two consequences follow:

- **A normal periodic refresh can see references up to 3 minutes old.** The refs cache is used whenever the request allows the revision cache. A user-requested refresh, a changed source, and every sync operation set `NoRevisionCache`, which skips it (how the controller decides is in [[05 - The Application Controller]]). A hard refresh sets `NoCache`, which skips both the refs cache and the manifest cache.
- **Fully qualified references are cheaper.** The upstream documentation (`docs/operator-manual/high_availability.md`, "Use Fully Qualified Git References") recommends `refs/heads/main` over `main` for very large repositories, because resolving a short name means iterating all references to find a match.

`ls-remote` failures are retried only if you ask for it. `ARGOCD_GIT_ATTEMPTS_COUNT` defaults to 1 (no retry); when raised, retries back off from `ARGOCD_GIT_RETRY_DURATION` (default 250 ms) by `ARGOCD_GIT_RETRY_FACTOR` (default 2) up to `ARGOCD_GIT_RETRY_MAX_DURATION` (default 5 s), and only for errors that look transient (server errors, timeouts, rate limits, connection resets). `ARGOCD_GIT_LS_REMOTE_PARALLELISM_LIMIT` (default 0, unlimited) caps concurrent `ls-remote` calls per repo-server process.

## The manifest cache

### What is in the key

The cache key is built by `manifestKey.String()` in `reposerver/cache/cache.go`:

```text
mfst|<tracking key>|<app name>|<revision>|<destination namespace>|<source hash + cluster hash>|<source integrity key>[|<installation ID>]
```

| Part | Where it comes from | Why it is in the key |
|---|---|---|
| Tracking key | Tracking method plus the application instance label key | The tracking metadata is written into every manifest |
| App name | `app.InstanceName(...)` (namespace-qualified for apps outside the control-plane namespace) | Tracking values differ per application |
| Revision | The resolved commit SHA, chart version or OCI digest | The content |
| Destination namespace | `spec.destination.namespace` | Tools such as Helm render it into objects |
| Source hash | FNV hash of the source spec as JSON, with `repoURL` and `targetRevision` blanked for non-Helm sources, plus referenced sources and their resolved SHAs | Every Helm value, Kustomize option and plugin parameter changes the output |
| Cluster hash | FNV hash of the destination's Kubernetes version and API versions | Helm `Capabilities` and Kustomize can render differently per cluster |
| Source integrity key | The project's effective source integrity policy | Signature verification results are part of the response |
| Installation ID | `installationID` in `argocd-cm`, if set | Several Argo CD instances can share one Redis |

FNV (Fowler–Noll–Vo) is a fast non-cryptographic hash; the two 32-bit hashes are added together into one number in the key. The practical upshot: any change to the source spec, to the cluster version or to tracking settings is a cache miss, and a new commit is always a cache miss unless `manifest-generate-paths` moves the entry (below).

Each value is stored with a hash of its own contents (`CachedManifestResponse.CacheEntryHash`). `GetManifests` recomputes it on read, and a mismatch or an empty entry is logged as `Manifest hash did not match expected value or cached manifests response is empty, treating as a cache miss` and deleted.

### How long things live

All three values below are flags on `argocd-repo-server`, defined in `AddCacheFlagsToCmd` in `reposerver/cache/cache.go`:

| Setting | Env variable | Default | What it governs |
|---|---|---|---|
| `--repo-cache-expiration` | `ARGOCD_REPO_CACHE_EXPIRATION` (`reposerver.repo.cache.expiration` in `argocd-cmd-params-cm`) | 24h | Manifests, app details, app lists, revision metadata |
| `--revision-cache-expiration` | `ARGOCD_RECONCILIATION_TIMEOUT` (`timeout.reconciliation` in `argocd-cm`) | 3m | Git refs, Helm index, OCI tags, i.e. "what does this name point to now" |
| `--revision-cache-lock-timeout` | `ARGOCD_REVISION_CACHE_LOCK_TIMEOUT` (`reposerver.revision.cache.lock.timeout`) | 10s | The `ls-remote` deduplication lock |

The 24-hour default rests on one assumption: the same commit always renders to the same manifests. That is true for plain YAML and for self-contained charts. It is false when rendering reaches outside the commit: a Kustomize remote base pinned to a branch, a Helm chart re-published under the same version, a plugin that reads an external API. The upstream HA guide names exactly these cases and suggests lowering `--repo-cache-expiration` (for example to `1h`) in low-volume environments, at the cost of more generation. A hard refresh is the per-application escape hatch.

### Error caching

A failing render is expensive and usually fails the same way next time. `getManifestCacheEntry` and `runManifestGenAsync` implement a back-off with three knobs, read once at startup in `cmd/argocd-repo-server/commands/argocd_repo_server.go`:

| Env variable | Default | Effect |
|---|---|---|
| `ARGOCD_PAUSE_GEN_AFTER_FAILED_ATTEMPTS` | 3 | After this many consecutive failures for one cache key, stop running the tool. 0 disables error caching |
| `ARGOCD_PAUSE_GEN_MINUTES` | 60 | Resume after this many minutes, counted from the first failure, not the last |
| `ARGOCD_PAUSE_GEN_REQUESTS` | 0 | Resume after this many cached error responses have been served. 0 disables the request-count reset |

While paused, callers get the last error prefixed with `Manifest generation error (cached)`. A hard refresh bypasses the cache entirely (`NoCache`) and therefore also bypasses the pause. A successful generation resets the counters.

## Local clones and the repository lock

Each repo-server replica keeps one working copy per normalised repository URL, under a random UUID directory inside `os.TempDir()/_argocd-repo` (with the stock manifests, an `emptyDir` mounted at `/tmp`). `RandomizedTempPaths.GetPath` in `util/io/paths.go` assigns the directory the first time a URL is seen; `Service.Init` rediscovers existing clones after a container restart by reading each directory's `origin` remote. The clone is reused across commits: switching commit is a `git checkout`, and a fetch happens only when the commit is not present locally.

One working tree can hold only one commit at a time, so requests for the same repository have to coordinate. `repositoryLock.Lock` in `reposerver/repository/lock.go` is the whole policy:

```go
} else if state.revision == revision && state.allowConcurrent && allowConcurrent {
    // same revision already processing and concurrent processing allowed. Increment process count and go ahead.
    state.processCount++
```

- If nothing holds the clone, the request runs `init` (fetch and checkout) and takes it.
- If the clone is held **for the same revision** and both the holder and the newcomer allow concurrency, the newcomer joins. Fifty applications rendering fifty paths of the same commit run in parallel.
- Otherwise the newcomer waits on a condition variable until every holder releases, then tries again. A different commit always waits.

Whether a request "allows concurrency" is `ApplicationSource.AllowsConcurrentProcessing` in `pkg/apis/application/v1alpha1/types.go`. It is true for everything except Kustomize sources that set any of `images`, `commonLabels`, `commonAnnotations`, `namePrefix`, `nameSuffix`, `namespace`, `patches` or `components` in the Application spec, because Argo CD applies those by running `kustomize edit` on the checked-out `kustomization.yaml`, which modifies the working tree. Such an application takes the clone exclusively, and every other request for that repository waits behind it. The upstream monorepo guidance says plainly that there is no workaround for multiple Kustomize applications with parameter overrides in one repository, other than not using Application-level overrides.

The `clean` flag passed to `init` decides whether `git clean -ffdx` runs. It is true on the first use, after any exclusive (non-concurrent) holder, and whenever the revision differs from the last completed one, so files left by a previous render (for example vendored Helm dependencies and the `.argocd-helm-dep-up` marker) do not leak into the next commit.

Inside a shared lock, two Helm applications in the same chart directory might both try `helm dependency build`. `runHelmBuild` serialises that per directory with `manifestGenerateLock` and writes the `.argocd-helm-dep-up` marker so the build runs once per checkout.

Config Management Plugins add one more twist. The plugin path tars the application directory (or, with `--plugin-use-manifest-generate-paths`, only the annotated paths) and streams it to the sidecar. As soon as the tarball is sent, `runManifestGenAsync` signals on `tarDoneCh`, `GenerateManifest` returns from the locked operation, and the lock is released while the sidecar is still rendering. Plugins therefore hold the clone only for the copy, not for the render.

## manifest-generate-paths: reusing manifests across commits

A commit that changes `team-a/` invalidates the cache for every application in the repository, because the commit SHA is part of every key. The `argocd.argoproj.io/manifest-generate-paths` annotation on an Application lists the paths (semicolon-separated, relative to `spec.source.path` or absolute from the repository root, globs allowed) that actually feed its manifests.

When the annotation is set and the application has a previously synced revision, the controller calls `UpdateRevisionForPaths` before `GenerateManifest`. The repo server (`gitSourceHasChanges`):

1. resolves both the new revision and the synced revision to SHAs; if they are equal, nothing changed;
2. reads the changed file list for that pair from Redis, or computes it with `git diff` between the two commits (fetching the synced commit if it is missing, which with shallow clones needs the Git server to allow fetching by SHA);
3. matches the changed files against the annotation paths.

If no relevant file changed, `updateCachedRevision` renames the manifest cache entry from the old SHA's key to the new SHA's key (`SetNewRevisionManifests`), and the following `GenerateManifest` is a cache hit. If the comparison cannot be made, the source is treated as changed and manifests are regenerated.

> [!warning] Reused manifests keep the old commit's environment values
> Manifests moved to a new commit are byte-for-byte the old ones. If your templates use `ARGOCD_APP_REVISION` (or a plugin embeds the SHA), the moved manifests still carry the old SHA. `controller/state.go` handles this for the diff cache by checking that targets match the cached diff, but the rendered content itself is not re-rendered. Do not combine the annotation with templates that embed the revision.

The same mechanism is used by the API server's webhook handler (`util/webhook/webhook.go`, `storePreviouslyCachedManifests`), which writes the moved entry directly into Redis when a push does not touch an application's paths. Webhook details are in [[12 - Reconciliation Timing and Webhooks]].

## Isolation of untrusted content

A repository is tenant-controlled input, and rendering it runs real binaries. The repo server applies several layers of containment, all in `reposerver/repository/repository.go` unless noted:

- **Randomised, unlistable directories.** The root `_argocd-repo` directory is set to mode `0300` (write and traverse, no read), so a process cannot list it to discover other clones. Each clone directory is set to `0700` while a lock holder is using it and back to `0000` when the last holder releases it (`directoryPermissionInitializer`). Helm charts and OCI images extract into separate randomised directories.
- **Out-of-bounds symlink checks.** Before generation, `checkOutOfBoundsSymlinks` rejects a tree containing a symlink that resolves outside it, logging `repository contains out-of-bounds symlink` with a high-severity security field. The result is memoised per path, revision and skip list for 12 hours. `--allow-oob-symlinks` turns this off and is documented as "not recommended".
- **Size limits.** `--max-combined-directory-manifests-size` (default `10M`) for directory sources; `--helm-manifest-max-extracted-size` and `--oci-manifest-max-extracted-size` (default `1G` each, each with a `--disable-…` flag); `--streamed-manifest-max-tar-size` (default `100M`) and `--streamed-manifest-max-extracted-size` (default `1G`) for `GenerateManifestWithFiles`; `--helm-registry-max-index-size` (default `1G`).
- **Exec timeouts.** Every external command (`helm`, `kustomize`, `git`) runs through `util/exec` with a 90-second timeout (`ARGOCD_EXEC_TIMEOUT`), then a further 10 seconds (`ARGOCD_EXEC_FATAL_TIMEOUT`) before `SIGKILL`.
- **Error sanitising.** `runRepoOperation` registers a regular expression that replaces the randomised path with `<path to cached source>` in errors returned to callers.
- **Container hardening.** The stock Deployment runs as non-root with a read-only root filesystem, no privilege escalation, all capabilities dropped and the `RuntimeDefault` seccomp profile.
- **Transport.** The gRPC server uses TLS (Transport Layer Security) with the certificate from the `argocd-repo-server-tls` Secret, or a self-signed one generated at startup if the Secret is absent. Since v3.5 (`docs/operator-manual/upgrading/3.4-3.5.md`, "mTLS support for repo-server"): if a client CA bundle exists at `--client-ca-path` (default `/app/config/reposerver/mtls/client-ca.crt`, mounted from the optional `argocd-repo-server-mtls` Secret), the server requires and verifies client certificates (mTLS, mutual TLS, where both sides present certificates). If the file does not exist, mTLS is skipped and any client that can reach port 8081 can call every RPC.

> [!danger] The repo server trusts its network
> Without mTLS, the only thing protecting the repo server is who can reach it. Every request carries repository credentials chosen by the caller, and `GenerateManifest` will run plugins on any repository the request names. Keep the stock NetworkPolicy (`manifests/base/repo-server/argocd-repo-server-network-policy.yaml`, which admits port 8081 only from the API server, application controller, notifications controller and ApplicationSet controller pods) or an equivalent, or enable mTLS. The threat analysis is in [[04 - Threat Model - Repo Server and Manifest Generation]].

## Example

Ravi runs a monorepo at `git.example.com/platform/deploy.git` with forty applications. Rendering is slow after every merge, and the repo server was OOM-killed (OOM, out of memory: the kernel killed the container for exceeding its memory limit) during a mass refresh. He makes three changes: annotate applications with the paths they depend on, use a fully qualified branch reference, and cap parallel generation per replica.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments
  namespace: argocd
  annotations:
    # This app renders from apps/payments and the shared base; a commit elsewhere reuses cached manifests.
    argocd.argoproj.io/manifest-generate-paths: .;/bases/common
spec:
  project: payments
  source:
    repoURL: https://git.example.com/platform/deploy.git
    targetRevision: refs/heads/main
    # A Kustomize overlay with no spec.source.kustomize overrides, so renders can share the clone.
    path: apps/payments
  destination:
    name: prod
    namespace: payments
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  # At most 10 concurrent manifest generations per repo-server replica.
  reposerver.parallelism.limit: "10"
  # Lower than the 24h default because one base pulls a remote Kustomize component by branch.
  reposerver.repo.cache.expiration: "2h"
```

> [!info] Built from
> `docs/operator-manual/high_availability.md` ("argocd-repo-server", "Monorepo Scaling Considerations", "Manifest Paths Annotation") and the env-to-key wiring in `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3. The Application was validated against the v3.6.3 Application CRD. Both ConfigMap keys are read only at startup, so the repo-server Deployment needs a restart.

What changes: a commit under `apps/orders/` no longer regenerates `payments`; the controller's `UpdateRevisionForPaths` call moves the cached entry to the new SHA. A mass refresh after a commit to `bases/common/` still renders every affected application, but at most ten at a time per replica, and the rest wait on the semaphore (visible in `argocd_repo_parallelism_wait_duration_seconds`) instead of forking forty `kustomize` processes at once.

## Under the hood

The path of one `GenerateManifest` request, in the order the code runs (all in `argo-cd` at v3.6.3):

1. **`cmd/argocd-repo-server/commands/argocd_repo_server.go`, `NewCommand`.** Parses flags and env defaults (including the three `ARGOCD_PAUSE_GEN_*` values), builds the Redis-backed `reposervercache.Cache`, and calls `reposerver.NewServer`. It also starts the askpass server (a Unix socket through which `git` asks for credentials, `util/askpass`), the metrics and health endpoint on 8084, and the GnuPG keyring watcher when signature verification is enabled.
2. **`reposerver/server.go`, `NewServer`.** Builds the TLS config (self-signed fallback, optional client CA), the gRPC interceptors (logging, Prometheus, panic recovery, error sanitiser), message size limits (`ARGOCD_GRPC_MAX_SIZE_MB`, default 100 MB) and `repository.NewService(...)` rooted at `os.TempDir()/_argocd-repo`, then calls `Service.Init` to rediscover clones.
3. **`repository.go`, `Service.GenerateManifest`.** Starts a tracing span, short-circuits ref-only sources in multi-source applications (it only resolves their revision), defines `cacheFn` (wraps `getManifestCacheEntry`) and `operation` (wraps `runManifestGen`), computes `allowConcurrent` from `AllowsConcurrentProcessing`, and calls `runRepoOperation`.
4. **`runRepoOperation`.** Resolves the revision (`newClientResolveRevision`, `newHelmClientResolveRevision` or `newOCIClientResolveRevision`), resolves referenced sources' SHAs for multi-source Helm value files (`resolveReferencedSources`), calls `cacheFn(..., firstInvocation=true)`, increments `argocd_repo_pending_request_total`, acquires the parallelism semaphore, then branches: OCI and Helm extract and call `operation` directly; Git takes `repoLock.Lock(...)` with `checkoutRevision` as the init function, runs the symlink check, reads the commit SHA, calls `cacheFn(..., false)` again, and finally `operation`.
5. **`checkoutRevision` (package function).** `gitClient.Init()` creates the clone if needed; if the commit is not present, fetches (`git fetch origin` with no refspec for full clones to avoid repository bloat, or the specific revision at `depth` for shallow clones); `gitClient.Checkout` runs `git checkout --force`, `git lfs checkout` if LFS files exist, submodule update if `.gitmodules` exists and submodules are enabled (`ARGOCD_GIT_MODULES_ENABLED`, default true), and `git clean -ffdx` when `clean` is set or submodules are enabled. If checkout fails, it fetches the specific revision and checks out `FETCH_HEAD`.
6. **`runManifestGenAsync`** (in a goroutine). Deep-copies the source so overrides do not leak into the cache key, locks and checks out any `$ref` sources for multi-source Helm value files (rejecting two different revisions of the same repository), calls `GenerateManifests`, then builds the cache key and writes either the success entry or an updated error entry.
7. **`GenerateManifests`.** `newEnv` builds the `ARGOCD_APP_*` build environment; `GetAppSourceType` merges `.argocd-source.yaml` and `.argocd-source-<app>.yaml` overrides from the repository (only tool settings; `repoURL`, `path`, `chart` and `targetRevision` are restored afterwards) and detects the tool; the tool runs (`helmTemplate`, `kustomize.Build`, `runConfigManagementPluginSidecars` or `findManifests`); each resulting object is unpacked from `List` kinds, gets tracking metadata via `resourceTracking.SetAppInstance` unless it is a CRD, and is marshalled to JSON.
8. **Back in `GenerateManifest`.** If the plugin path signalled `tarDoneCh`, it waits for the final response or error after the lock is released; a `GlobNoMatchError` is mapped to the gRPC `NotFound` code.

The cache side lives in `reposerver/cache/cache.go`: `NewManifestKey` and `manifestKey.String` (the key), `GetManifests` and `SetManifests` (hash-checked entries), `SetNewRevisionManifests` (the rename used by `manifest-generate-paths`), and `GetOrLockGitReferences`, `TryLockGitRefCache`, `UnlockGitReferences` (the refs lock). The Redis client, compression and key prefix come from `util/cache`, covered in [[07 - Redis and the Caching Layers]].

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `Manifest generation error (cached): ...` persists after the underlying problem is fixed | Three consecutive failures paused generation for 60 minutes from the first failure | Hard refresh the application (`argocd app get <app> --hard-refresh`); or tune `ARGOCD_PAUSE_GEN_*` |
| Change in a Helm chart or remote Kustomize base not picked up for hours | Same commit, so the 24 h manifest cache answers; the content changed outside Git | Hard refresh; pin remote bases and chart versions; lower `--repo-cache-expiration` if this is normal for you |
| `Context deadline exceeded` on reconciliation | Render took longer than the controller's `--repo-server-timeout-seconds` (default 60) | Find the slow app in repo-server logs; raise the controller timeout; scale repo-server replicas |
| Monorepo renders crawl and `argocd_repo_pending_request_total` stays high | Kustomize applications with Application-level overrides take the clone exclusively; or many different commits of one repo are requested at once | Move overrides into the overlay in Git; use `manifest-generate-paths`; add replicas (each has its own clone) |
| Repo server OOM-killed or `fork/exec` errors during mass refresh | Unlimited parallel tool processes | Set `reposerver.parallelism.limit`; raise memory limits |
| `repository contains out-of-bounds symlinks. file: ...` | A symlink in the repository points outside it | Remove the symlink; `--allow-oob-symlinks` only if you accept the risk |
| `Failed to fetch revision ...` or `failed to list refs` intermittently | Git server rate limiting or flaky network | `ARGOCD_GIT_ATTEMPTS_COUNT` greater than 1; webhooks instead of frequent polling; check `argocd_git_lsremote_fail_total` |
| Disk full in the repo-server pod | Many or large clones in the `/tmp` `emptyDir`, or CMP discovery copying the repository per plugin | Mount a larger volume at `/tmp`; plugin tar exclusions |
| A commit elsewhere in the repo still re-renders an annotated app | Annotation paths do not cover what changed, the synced revision is missing, or the shallow fetch of the synced SHA failed | Check the annotation; look for `Unable to fetch synced revision` in logs; allow fetch-by-SHA on the Git server |

## Debugging

- **Follow one application through the logs.** `GenerateManifest` logs carry `application` and `cacheKey`. The messages to look for are `manifest cache hit`, `manifest cache miss`, `setting manifests cache`, `manifest error cache hit: <source>/<revision>`, `manifest error cache hit and reset`, `setting manifests cache (error)` and, for path-based reuse, `manifest cache moved`.
- **See what the repo server renders.** `argocd app manifests <app> --source git --revision <rev>` asks the API server, which calls `GenerateManifest`, and prints the result. Compare with `--source live`.
- **Force a fresh render.** `argocd app get <app> --hard-refresh` sets the `argocd.argoproj.io/refresh: hard` annotation; the controller then calls with `NoCache` and `NoRevisionCache`.
- **Metrics on port 8084** (`reposerver/metrics/metrics.go`):
  - `argocd_git_request_total{repo,request_type}` and `argocd_git_request_duration_seconds` (`request_type` is `ls-remote` or `fetch`): how often you hit the Git server.
  - `argocd_git_fetch_fail_total` and `argocd_git_lsremote_fail_total` (`repo`, `revision`).
  - `argocd_repo_pending_request_total{repo}`: requests that passed the cache check and are waiting for or holding the semaphore and lock. A persistently high value for one repository means lock contention.
  - `argocd_repo_parallelism_wait_duration_seconds`: time spent waiting for the parallelism semaphore.
  - `argocd_redis_request_total` and `argocd_redis_request_duration_seconds`: cache traffic.
  - gRPC server metrics from the Prometheus interceptor; per-call latency histograms need `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true`, which the HA guide warns is expensive.
- **Health endpoints.** `/healthz` answers readiness. `/healthz?full=true` (the liveness probe) makes the server dial its own gRPC port and run a gRPC health check, so a wedged gRPC server gets restarted.
- **Tracing.** With `--otlp-address` set, `reposerver.GenerateManifest`, `reposerver.GenerateManifests` and `reposerver.checkoutRevision` spans join the controller's `controller.GetRepoObjs` span; see [[04 - Logs, Tracing and Observability]].

## When to use which repo-server lever

| Situation | Lever | Trade-off |
|---|---|---|
| Many apps in one repo, most commits touch few of them | `manifest-generate-paths` annotation | Wrong paths mean stale manifests; do not use with revision-embedding templates |
| Repo server OOM or fork failures | `reposerver.parallelism.limit` | Requests queue; refreshes take longer under load |
| Rendering depends on things outside the commit | Lower `reposerver.repo.cache.expiration` or hard refresh | More generation, more load |
| Huge number of refs, slow resolution | Fully qualified `targetRevision`; webhooks instead of short polling | Slightly less readable specs |
| Flaky Git server | `ARGOCD_GIT_ATTEMPTS_COUNT`, `ARGOCD_GIT_LS_REMOTE_PARALLELISM_LIMIT` | Slower failure detection |
| Exclusive locking from Kustomize overrides | Move overrides into Git overlays | One more overlay directory per variant |
| Overall throughput | More repo-server replicas | Each replica keeps its own clones and disk; the Redis cache is shared |
| Untrusted tenants share the instance | mTLS (`argocd-repo-server-mtls`), NetworkPolicy, keep symlink checks on | Certificate management |

## Sources

- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `NewCommand`, at v3.6.3
- `argo-cd` `reposerver/server.go`, `NewServer`, `CreateGRPC`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `GenerateManifest`, `runRepoOperation`, `runManifestGenAsync`, `getManifestCacheEntry`, `GenerateManifests`, `checkoutRevision`, `fetch`, `gitSourceHasChanges`, `UpdateRevisionForPaths`, `runHelmBuild`, `directoryPermissionInitializer`, `checkOutOfBoundsSymlinks`, `mergeSourceParameters`, `newEnv`, at v3.6.3
- `argo-cd` `reposerver/repository/lock.go`, `repositoryLock.Lock`, at v3.6.3
- `argo-cd` `reposerver/cache/cache.go`, `AddCacheFlagsToCmd`, `manifestKey.String`, `GetManifests`, `SetNewRevisionManifests`, `GetOrLockGitReferences`, at v3.6.3
- `argo-cd` `reposerver/metrics/metrics.go` and `reposerver/metrics/githandlers.go`, at v3.6.3
- `argo-cd` `reposerver/apiclient/clientset.go`, `MaxGRPCMessageSize`, `NewConnection`, at v3.6.3
- `argo-cd` `util/git/client.go`, `Init`, `Checkout`, `getRefs`, `LsRemote`, retry `init`, at v3.6.3
- `argo-cd` `util/exec/exec.go`, `initTimeout`, at v3.6.3
- `argo-cd` `util/io/paths.go`, `RandomizedTempPaths`, at v3.6.3
- `argo-cd` `util/tls/tls.go`, `CreateServerTLSConfig`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationSource.AllowsConcurrentProcessing`, `ApplicationSourceKustomize.AllowsConcurrentProcessing`, at v3.6.3
- `argo-cd` `controller/state.go`, `GetRepoObjs`, `evaluateRevisionChanges`, at v3.6.3
- `argo-cd` `util/webhook/webhook.go`, `storePreviouslyCachedManifests`, at v3.6.3
- `argo-cd` `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md` at v3.6.3
- `argo-cd` `docs/operator-manual/architecture.md` at v3.6.3

## Key takeaways

- The repo server turns a source at a revision into manifests. It does not decide sync status, does not write to clusters, and does not authorise callers.
- Every call resolves the revision first, then checks the Redis manifest cache. Only a miss touches the clone, the lock and the tools.
- The manifest cache key contains the resolved commit, the full source spec, the destination namespace, the cluster version and API list, and tracking settings. Change any of them and you get a miss.
- Defaults from code: manifests 24 h, refs and Helm index 3 min, refs lock 10 s, error pause after 3 failures for 60 min, exec timeout 90 s, unlimited parallelism.
- One clone per repository per replica. Requests for the same commit share it; a different commit, or a Kustomize source with Application-level overrides, waits.
- `manifest-generate-paths` lets a new commit inherit cached manifests when the watched paths did not change, at the price of reusing byte-identical output.
- Untrusted content is contained by randomised unlistable directories, symlink checks, size limits and timeouts, but the gRPC port itself is open to anyone on the network unless mTLS or a NetworkPolicy restricts it.

## Common misconceptions

- **"The repo server polls Git every 3 minutes."** It never polls. The controller decides when to refresh; the repo server only answers calls. The 3 minutes is the default TTL of the refs cache (or `timeout.reconciliation` when that key is set) and, separately, the controller's periodic Git comparisons are 120 to 300 seconds apart with defaults ([[05 - The Application Controller]]).
- **"A new commit means all my apps re-render."** Without `manifest-generate-paths`, yes, every application on that repository misses the cache. With it, only those whose paths changed.
- **"Hard refresh just re-reads Git."** It also bypasses the manifest cache, the refs cache and the error pause, forcing the tool to run again.
- **"Helm apps in one repo render one at a time."** Since v3.0 Helm sources allow concurrency; the serialised cases are Kustomize sources with Application-level overrides, and requests for different commits of the same repository.
- **"The repo server checks project permissions."** It renders whatever it is asked to. Permission checks happen in the controller and the API server before the call.

## Self-check questions

1. List the steps of `runRepoOperation` for a Git source in order, and say which ones a cache hit skips.
2. Two applications in the same repository render the same commit. One uses a Helm chart, the other a Kustomize overlay with `spec.source.kustomize.images` set. What happens when both requests arrive together?
3. Why does the code check the manifest cache a second time after taking the repository lock?
4. A periodic refresh shows the old commit even though you pushed 90 seconds ago and no webhook is configured. Name two caches that could explain it.
5. With default settings, a chart fails to render at 10:00, 10:03 and 10:06. When does the repo server next run `helm template` for that key if nobody hard-refreshes?
6. What does `UpdateRevisionForPaths` do when the watched paths did not change, and what is the risk?
7. What protects the repo server's gRPC port in a default install, and what does v3.6 add?

> [!success]- Answers
> 1. Resolve the revision (ls-remote or refs cache); resolve referenced sources; first cache check; increment pending requests; acquire the parallelism semaphore; take the repository lock with fetch and checkout as init; out-of-bounds symlink check; read the commit SHA; second cache check; run the operation (generate and cache). A cache hit at the first check skips everything after it.
> 2. The Helm request allows concurrency; the Kustomize request does not (`images` is one of the fields that forces exclusive processing, because Argo CD runs `kustomize edit`). Whichever arrives second waits until the first releases the clone, even though the commit is the same. The Kustomize request then gets a cleaned checkout.
> 3. The request may have waited for the semaphore and the lock while another request for the same key generated and cached the manifests. Checking again avoids rendering twice ("double-check locking").
> 4. The repo server's `git-refs|<repo>` cache (TTL `--revision-cache-expiration`, default 3 min), used by periodic refreshes because they allow the revision cache; and the controller's own timing (refresh every 120 s plus up to 60 s jitter by default), so the refresh may simply not have happened yet. A user-requested refresh skips the refs cache.
> 5. After the third failure generation is paused. `ARGOCD_PAUSE_GEN_MINUTES` is 60, counted from the first failure, so the first attempt that runs the tool again is the first request at or after 11:00. `ARGOCD_PAUSE_GEN_REQUESTS` is 0 by default, so request counts do not reset it.
> 6. It renames the cache entry from the old commit's key to the new commit's key, so the next `GenerateManifest` is a hit. The manifests are identical to the old ones, so anything that embeds the revision (such as `ARGOCD_APP_REVISION`) is stale, and wrong annotation paths hide real changes.
> 7. TLS with a server certificate (self-signed if no Secret is provided) and, in the stock manifests, a NetworkPolicy; there is no caller authentication. v3.5 added optional mTLS: if `client-ca.crt` from the `argocd-repo-server-mtls` Secret is mounted, clients must present a certificate signed by that CA.

## Exercises

1. Read `repositoryLock.Lock` in `reposerver/repository/lock.go` and draw a timeline for three requests: A (commit 1, concurrent), B (commit 1, concurrent) and C (commit 2), arriving A, C, B. Who waits for whom, and when does `clean` become true?
2. Take one Application in your organisation that uses Kustomize. List every field in its `spec.source.kustomize` and decide whether it forces exclusive locking. Sketch how to move those settings into an overlay.
3. Write the manifest cache key parts for an application `team-a/web` (in the `team-a` namespace with apps-in-any-namespace) with annotation tracking, deployed to namespace `web` on a cluster running Kubernetes 1.33. Which of these would change if the cluster were upgraded?
4. Predict the log lines the repo server emits for: a first render, a second render of the same commit, three failing renders, and a fourth request ten minutes later.
5. Design the `manifest-generate-paths` values for a repository with `apps/<name>/`, a shared `bases/` tree and a `charts/` tree used by some apps. Where would a wrong value cause a missed deployment?

## What changed in your mental model?

Before: the repo server is "the bit that clones Git", and generating manifests is cheap. After: it is a cache-first rendering service whose behaviour is governed by a cache key, a per-clone lock and a handful of TTLs. Most surprises (stale manifests, monorepo slowness, cached errors) are explained by one of three facts: the key contains the commit and the full source spec, the lock serialises different commits and mutating Kustomize settings, and the 24-hour TTL assumes rendering is a pure function of the commit.

## Can you explain this to a teammate?

A teammate says "we re-published the chart with a fix under the same version, but Argo CD still deploys the broken one, so Argo CD must be caching the chart forever". In two minutes, explain which cache answered, why the 24-hour default exists, what a hard refresh does differently, and what process change avoids the problem.

## Red-team this design

> A platform team runs one Argo CD for 300 teams with a single monorepo. To give teams flexibility, every Application sets `spec.source.kustomize.images` and `namePrefix`. Repo-server parallelism is unlimited "for speed". The repo-server NetworkPolicy was removed because it broke a custom CI job that calls `GenerateManifest` directly to preview manifests. `--allow-oob-symlinks` is on because one team's repository uses symlinks to a shared directory. `ARGOCD_PAUSE_GEN_AFTER_FAILED_ATTEMPTS` is set to 0 so that errors are "always fresh".

What can go wrong?

> [!success]- Discussion
> - **`images` and `namePrefix` on every Application:** every request takes the clone exclusively, so all 300 teams' renders serialise per replica, and every switch between applications cleans the tree. Move these into overlays.
> - **Unlimited parallelism:** a mass refresh after a commit to a shared base forks hundreds of `kustomize` processes and OOM-kills the pod, which loses all in-flight work.
> - **No NetworkPolicy and no mTLS:** anything in the cluster network can call `GenerateManifest` with arbitrary repository URLs and credentials, drive plugins, and read rendered output (including secrets rendered from templates). Restore the policy and give the CI job its own path through the API server (`argocd app manifests`), or enable mTLS.
> - **Out-of-bounds symlinks allowed:** a tenant can commit a symlink that points at files outside their checkout, potentially at other material on the repo-server filesystem, and have it rendered into manifests. Replace the symlinks with Kustomize components or a shared base.
> - **Error caching off:** a broken chart re-renders on every refresh of every application that uses it, multiplying load exactly when something is already wrong.
> - **Better design:** overlays instead of Application-level overrides, `manifest-generate-paths` per application, a parallelism limit sized to memory, the NetworkPolicy and mTLS, symlink checks on, default error caching.

## Common interview and system-design question

*"How does Argo CD avoid regenerating manifests for every application on every refresh, and where does that break down?"* A strong answer walks the request path (resolve revision, cache check, semaphore, lock, checkout, render, cache write), names the cache key components and the default TTLs, and explains the two big breakdowns: a new commit invalidates every application on that repository (mitigated by `manifest-generate-paths` and webhooks), and rendering that depends on things outside the commit is cached for 24 hours. Strong candidates mention the per-clone lock and the Kustomize override exception, error caching, and that scaling out replicas multiplies clones but shares the Redis cache.

## What to build next

Do exercise 1 with the source open: the lock is short, and once you can trace three requests through it you can predict most monorepo performance problems. Then read [[05 - The Application Controller]], which shows when and why the controller calls the repo server, and which flags (`NoCache`, `NoRevisionCache`) it passes each time.

**Next:** [[05 - The Application Controller]]
