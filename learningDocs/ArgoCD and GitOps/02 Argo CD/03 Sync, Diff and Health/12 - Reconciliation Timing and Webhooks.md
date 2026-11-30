#argocd #app-controller #sync #scaling

# Reconciliation timing and webhooks

> [!abstract] What you will learn
> - The four things that make the controller look at an Application, and which of them check Git.
> - The exact periodic cadence at v3.6.3: informer resync, jitter and the `reconciledAt` expiry check, and why consecutive Git checks are 120 to 300 seconds apart with defaults, not "every 3 minutes".
> - Why a new commit can stay invisible for longer than one interval: the repo server's cached branch resolution, and which refreshes bypass it.
> - What `timeout.reconciliation`, `timeout.reconciliation.jitter` and `timeout.hard.reconciliation` really change, including setting the timeout to 0.
> - How the webhook handler works end to end: parsing and secrets, matching Applications, `manifest-generate-paths`, manifest cache warming, refresh jitter and its queues.
> - How to size and tune timing for large instances, and how to debug "Argo CD did not notice my commit".

## The problem

Asha merges a one-line image bump to `main` at 10:00:00. Argo CD shows the new revision at 10:04:30. The next day a similar change appears after 40 seconds. Her colleague says Argo CD "polls every 3 minutes", which explains neither. Ravi, meanwhile, runs 2,000 Applications from three monorepos; every couple of minutes the repo server's CPU spikes and Git hosting rate-limits his instance.

Both problems are about *when* the application controller decides to compare an Application with Git, and how fresh the answer is when it does. GitOps tools are level-based: they converge on the desired state whenever they look, so looking late is safe but slow, and looking often is fast but expensive ([[02 - Desired State and Reconciliation Loops]]). This chapter is the precise description of when Argo CD looks. The user-facing commands (Refresh, Hard Refresh, Sync) are in [[01 - Refresh, Hard Refresh and Sync]]; the controller's queues and comparison levels are in [[05 - The Application Controller]]. The high-level push-versus-pull view of webhooks is in [[03 - Push vs Pull Delivery]].

## What makes the controller look

The controller's refresh queue (`app_reconciliation_queue`) receives an Application for four kinds of reasons. On each item, `needRefreshAppStatus` in `controller/appcontroller.go` decides whether to compare and at which *comparison level*. The level decides how much work is done.

| Trigger | Where it comes from | Level | Checks Git? | Bypasses the repo server's revision cache? |
|---|---|---|---|---|
| Refresh annotation `argocd.argoproj.io/refresh` (`normal` or `hard`) | A user (UI, CLI, API) or the webhook handler | 3, `CompareWithLatestForceResolve` | Yes | Yes; `hard` also bypasses the manifest cache |
| Spec change (`spec.source(s)` differ from what was last compared) | Someone edited the Application | 3 | Yes | Yes |
| Periodic expiry (`status.reconciledAt` older than `timeout.reconciliation`) | Informer resync plus jitter | 2, `CompareWithLatest` | Yes | No |
| Hard expiry (`timeout.hard.reconciliation`, off by default) | Informer resync | 2, with a hard refresh | Yes | Yes, and the manifest cache too |
| Destination, `managedNamespaceMetadata` or `ignoreDifferences` changed | Someone edited the Application | 2 | Yes | No |
| A managed resource changed in the cluster | Cluster cache watch, `handleObjectUpdated` | 1, `CompareWithRecent` | No: re-diffs against the last generated manifests | n/a |
| A child of a managed resource, or an orphan candidate, changed | Same | 0, `ComparisonWithNothing` | No: rebuilds the resource tree only | n/a |

Only levels 2 and 3 update `status.reconciledAt`: the controller sets it to the time just before the comparison starts, `if app.Status.ReconciledAt == nil || comparisonLevel >= CompareWithLatest`. Cluster events, however frequent, never postpone the periodic Git check, and a webhook or manual refresh resets its clock.

> [!info] Resource events have their own tuning
> Level 0 and 1 refreshes are driven by watch events from the destination clusters. High-churn objects (operators that update `status` constantly) cause many of them. `resource.ignoreResourceUpdatesEnabled` (default `true`) and `resource.customizations.ignoreResourceUpdates.*` suppress refreshes for updates that touch only ignored fields, and `generation`, `resourceVersion` and `managedFields` are always ignored (`docs/operator-manual/reconcile.md`). Look for the controller log line "Requesting app refresh caused by object update" to find the noisy kinds. Diff customisation itself is in [[03 - Diff Customization and ignoreDifferences]].

## The periodic cadence, exactly

Three settings in `argocd-cm`, read by the controller at startup through environment variables (`manifests/base/application-controller/argocd-application-controller-statefulset.yaml`), so changing them requires a controller restart:

| `argocd-cm` key | Env var / flag | Default (from code) |
|---|---|---|
| `timeout.reconciliation` | `ARGOCD_RECONCILIATION_TIMEOUT` / `--app-resync` | 120 s (`defaultAppResyncPeriod`) |
| `timeout.reconciliation.jitter` | `ARGOCD_RECONCILIATION_JITTER` / `--app-resync-jitter` | 60 s (`defaultAppResyncPeriodJitter`) |
| `timeout.hard.reconciliation` | `ARGOCD_HARD_RECONCILIATION_TIMEOUT` / `--app-hard-resync` | 0, disabled (`defaultAppHardResyncPeriod`) |

The mechanism has three parts, all in `controller/appcontroller.go`:

1. **Informer resync.** `newApplicationInformerAndLister` creates the Application informer with a resync period equal to `timeout.reconciliation` (or `timeout.hard.reconciliation` if that is set and smaller). On every resync, client-go replays *every* Application to the update handler with an unchanged `resourceVersion`. Nothing is read from the Kubernetes API for this; it replays the informer's cache.
2. **Jitter.** In `applicationEventHandlerFuncs`, `UpdateFunc` recognises a resync by `oldApp.ResourceVersion == newApp.ResourceVersion` and, if jitter is non-zero, enqueues the app after `time.Duration(float64(ctrl.statusRefreshJitter) * rand.Float64())`: a uniform random delay in [0, jitter).
3. **Expiry check.** When a worker takes the item, `comparisonExpiry` reports "soft expired" if `reconciledAt + timeout` is before now (`ApplicationStatus.Expired`). Only then does it compare with Git, logging `Refreshing app status (comparison expired, requesting refresh. reconciledAt: ..., expiry: 2m0s), level (2)`. Otherwise the item is dropped.

```mermaid
sequenceDiagram
    participant Inf as Application informer
    participant Q as Refresh queue
    participant W as Worker
    participant RS as Repo server
    Note over Inf: every timeout.reconciliation (120 s)
    Inf->>Q: replay app after random 0 to 60 s
    Q->>W: needRefreshAppStatus
    alt reconciledAt + 120 s already passed
        W->>RS: GenerateManifest (level 2, revision cache allowed)
        W->>W: diff, status, reconciledAt = start time
    else not yet expired
        W->>W: drop, wait for the next resync
    end
```

### What that means in seconds

Call the timeout T and the maximum jitter J. Suppose the last periodic comparison ran at offset d₁ after a resync. The next resync comes T later, and its random offset is d₂:

- If d₂ > d₁, the check runs T + (d₂ − d₁) after the last comparison, which is past the expiry, so the app is compared. Gap: between T and T + J.
- If d₂ ≤ d₁, the check runs at or slightly before `reconciledAt + T`, so the comparison has not expired and the item is dropped. The resync after that comes at 2T + d₃, which is always expired while J < T. Gap: between 2T − J and 2T + J.

With the defaults (T = 120 s, J = 60 s), consecutive periodic Git comparisons of one Application are **120 to 300 seconds apart**: 120 to 180 s when the expiry check passes, 180 to 300 s when it just misses. This is derived from the code; the docs describe it as "every 3 minutes" (`docs/operator-manual/webhook.md`) and "120 seconds + up to 60 seconds of jitter" (`docs/faq.md`), which is a fair summary of the usual case but not a bound.

With jitter set to 0, every app is enqueued at the moment of the resync, and whether the check passes depends on small timing differences between consecutive passes (queue wait, the time at which `reconciledAt` was taken). The cadence can then alternate between T and 2T. Also derived from the code; keep some jitter.

> [!warning] Jitter is not "added to the timeout"
> The comment in `docs/operator-manual/argocd-cm.yaml` says that with a 3-minute timeout and 1 minute of jitter "the actual timeout will be between 3 and 4 minutes". That describes one resync cycle. Because the expiry check compares against the previous comparison's own jittered start, about half the cycles miss and wait for the next resync, so the real spread is wider, as derived above.

### The second delay: cached branch resolution

A periodic comparison (level 2) asks the repo server to resolve `targetRevision` (for example `main`) to a commit while *allowing* its revision cache. The Git client in `util/git/client.go` (`getRefs`) then answers `ls-remote` from a Redis entry `git-refs|<repo>` if one exists, and only calls the Git server on a miss. That entry is written with the repo server's `--revision-cache-expiration` (`reposerver/cache/cache.go`), whose default is read from `ARGOCD_RECONCILIATION_TIMEOUT` with a fallback of **3 minutes**. The repo server Deployment maps that variable to `timeout.reconciliation` from `argocd-cm`, marked optional, so:

| `timeout.reconciliation` in `argocd-cm` | Branch resolution may be stale for up to |
|---|---|
| Not set (the default install) | 3 minutes |
| Set, for example `120s` | That value |
| Set to `0` | The default cache expiration, 24 hours unless `ARGOCD_DEFAULT_CACHE_EXPIRATION` says otherwise (comment in `docs/operator-manual/argocd-cm.yaml`; the FAQ mentions the same variable) |

The cache is shared per repository, so it is refreshed by whichever application or refresh misses it first. A push that lands just after the entry was written stays invisible to level-2 comparisons until it expires, and is picked up by the first periodic comparison after that. Derived worst case with defaults: the 3-minute cache window plus one comparison gap of up to 300 seconds. That explains Asha's 4.5 minutes. Level-3 refreshes (webhooks, manual refresh, spec changes) call `ls-remote` without reading the cache and write the fresh result back, which also speeds up every other app on that repository.

> [!tip] Commit-to-detection at a glance
> Webhook: seconds (plus the webhook's refresh queue and jitter, below). Manual refresh: seconds. Periodic only, defaults: usually 2 to 3 minutes, occasionally longer, and in a derived worst case around 8 minutes. If minutes matter, configure webhooks.

### Hard reconciliation

`timeout.hard.reconciliation` adds a second, independent expiry. When it expires, `needRefreshAppStatus` keeps level 2 but sets the refresh type to hard, so the comparison runs with `noCache`: no revision cache and no manifest cache, regenerating every manifest from scratch. It exists for sources whose output can change without a new commit (Helm charts with floating dependencies, plugins that read external data). It is expensive at scale; if you use it, make it long. When it is set and smaller than `timeout.reconciliation`, it also becomes the informer resync period.

### Turning periodic checks off

`timeout.reconciliation: 0s` makes the controller command use a 100-year resync period (`NewCommand` in `cmd/argocd-application-controller/commands/argocd_application_controller.go`) and makes `comparisonExpiry` treat the timeout as never expiring ("A timeout <= 0 disables time-based expiry only"). Changes in Git are then seen only through webhooks, manual refreshes and spec changes. Cluster drift is still detected immediately through watch events, because those are level 1. The FAQ advises against 0 ("failure of webhooks due to network issues, misconfiguration etc.") and suggests a long interval such as `15m` or `1h` when webhooks are in place.

## Webhooks

A webhook is an HTTP call that the Git provider (or a registry) sends to Argo CD when something is pushed. It carries no desired state. All it can do is ask the controller to refresh matching Applications now, at level 3. The rest of the loop is identical to a periodic refresh, which is why the docs can treat payloads as untrusted ([[03 - Push vs Pull Delivery]]).

```mermaid
sequenceDiagram
    participant G as git.example.com
    participant H as argocd-server /api/webhook
    participant P as Payload queue (50,000)
    participant E as HandleEvent workers (50)
    participant R as Refresh queue and workers (20)
    participant K as Kubernetes API
    participant C as Application controller
    G->>H: POST push event
    H->>H: size limit, parser by header, secret check
    H->>P: enqueue (503 if full)
    H-->>G: 200
    P->>E: payload
    E->>E: match repo URL, revision, changed paths
    E->>R: refresh request (jittered above threshold)
    R->>K: merge patch refresh annotation (normal) and timestamp
    K-->>C: Application update event
    C->>C: level 3 refresh, bypasses revision cache
```

### Receiving and authenticating

`server/server.go` registers `/api/webhook` on the API server. `(*ArgoCDWebhookHandler).Handler` in `util/webhook/webhook.go`:

1. Wraps the body in `http.MaxBytesReader` with `webhook.maxPayloadSizeMB` (default 50 MB).
2. Picks the first parser whose `CanHandle` matches the request (by provider-specific headers): GitHub, GitLab, Bitbucket Cloud, Bitbucket Server, Azure DevOps, Gogs, and registry events (GHCR, Harbor, Docker Hub). No parser: `400 Unknown webhook event`.
3. The parser verifies the shared secret from `argocd-secret` (`webhook.github.secret`, `webhook.gitlab.secret`, `webhook.bitbucket.uuid`, `webhook.bitbucketserver.secret`, `webhook.gogs.secret`, `webhook.azuredevops.username`/`password`, `webhook.harbor.secret`, `webhook.dockerhub.secret`). For Git providers the secret is optional; when it is set and does not match, parsing fails and the request ends with `400` "Webhook processing failed" (GitHub logs "GitHub webhook HMAC verification failed"). Registry authentication failures return `401 Unauthorized`. A payload that is too large or corrupt returns `400` with "payload must be valid JSON under 50 MB". A non-POST method gets `405`.
4. A parser that recognises but deliberately skips an event returns `200` without queuing.
5. Otherwise it puts the payload on an in-memory channel of `payloadQueueSize = 50000`. If the channel is full: `503` "Queue is full, discarding webhook payload". The event is lost, and the periodic refresh will catch up later.

The channel and the refresh queue live in the memory of the API server replica that received the request. A restart drops whatever was queued; nothing is persisted.

> [!warning] Bitbucket Server needs the secret
> For Bitbucket Server (Data Center) the handler fetches the list of changed files from the server's API, and the docs state it does so only when the webhook was verified against `webhook.bitbucketserver.secret` "(required to prevent SSRF)". SSRF, server-side request forgery, is tricking a server into making requests on an attacker's behalf. Without the secret, path filtering cannot work for that provider.

### Matching Applications

`webhookParallelism` goroutines (default 50, `--webhook-parallelism-limit`, `server.webhook.parallelism.limit` in `argocd-cmd-params-cm`) take payloads and run `HandleEvent`:

1. `affectedRevisionInfo` extracts the repository web URL(s), the revision (branch or tag name), whether the default branch was touched (`touchedHead`), the before and after commit SHAs, and the changed files where the provider reports them. If no URL is found it logs "Ignoring webhook event". Otherwise it logs `Received push event repo: <url>, revision: <rev>, touchedHead: <bool>` and increments `argocd_webhook_requests_total{repo}`.
2. It lists Applications from the API server's informer (control-plane namespace plus enabled application namespaces). For each source (and the dry source of a Source Hydrator app, which is Beta at v3.6.3) it requires:
   - `sourceRevisionHasChanged`: `targetRevision` of `HEAD` or empty matches only pushes that touched the default branch; otherwise the pushed branch or tag name must equal `targetRevision` (with `refs/heads/` or `refs/tags/` stripped), or satisfy it as a semver constraint (`CompareRevisions`). Branch and tag names are not distinguished: a push to branch `x` also refreshes apps on `refs/tags/x` (a note in the docs).
   - `sourceUsesURL`: the source's `repoURL` matches the webhook URL by a case-insensitive regex built in `GetWebURLRegex`: same host and path, with optional scheme (`http`, `https`, `ssh`), user, `ssh.` or `altssh.` prefix, port and `.git` suffix.
   - `path.AppFilesHaveChanged`: at least one changed file falls under the app's refresh paths. With the annotation `argocd.argoproj.io/manifest-generate-paths` those are the listed paths (semicolon-separated, relative to the source path or absolute from the repo root); without it, any change counts. Manifest generation at scale and this annotation are covered in [[05 - Manifest Generation at Scale]].
3. A matching app gets a refresh request ("refreshing app from webhook"), at most once per app per URL.
4. A source that matches URL and revision but whose paths did *not* change triggers **manifest cache warming** (`storePreviouslyCachedManifests`), when the payload has before and after SHAs: the cached manifests for the old commit are copied to the cache key of the new commit, so that the next periodic refresh, which resolves the new SHA, finds them and skips generation. Outcomes are counted in `argocd_webhook_store_cache_attempts_total{repo,successful}`. It is not supported for multi-source apps with `ref` sources. It can be turned off globally with `ARGOCD_WEBHOOK_MANIFEST_CACHE_WARM_DISABLED=true` on the API server, or per repository with `webhookManifestCacheWarmDisabled: "true"` in the repository Secret; `docs/operator-manual/high_availability.md` recommends that for large monorepos with plain YAML.

### Refresh queue and jitter

Refresh requests go into a delaying work queue processed by `--webhook-refresh-workers` goroutines (default 20, `server.webhook.refresh.workers`). Within one event, the first `webhook.refresh.jitter.threshold` matching apps (default 10) are queued immediately; any beyond that are delayed by a random amount up to `webhook.refresh.jitter` (default `0s`, meaning no delay). Both keys live in `argocd-cm` and are read when the API server builds the handler at startup (`server/server.go` calls `GetWebhookRefreshJitter` and `GetWebhookRefreshJitterThreshold` once), so changing them needs an API server restart.

Each worker calls `argo.RefreshApp` (`util/argo/argo.go`) with `RefreshTypeNormal`. That function sends a JSON merge patch setting `argocd.argoproj.io/refresh: normal` and a fresh `argocd.argoproj.io/refresh-timestamp` (plus `hydrate` annotations for hydrator dry sources), retrying up to five times on conflicts with 100 ms pauses. It logs "Requested app '<name>' refresh". That patch is the webhook's only effect on Kubernetes.

The controller sees the annotation through its informer, refreshes at level 3, and removes the annotation after persisting status with a patch that first tests that the timestamp is unchanged, so a second webhook that arrived during the refresh is not lost (`docs/operator-manual/webhook.md`, "Application Annotations Used by Webhooks").

> [!info] ApplicationSets have their own webhook
> The ApplicationSet controller has a separate webhook endpoint and configuration for the Git, pull request, OCI and plugin generators (the SCM provider generator is never webhook-refreshed). Argo CD's `/api/webhook` does not regenerate ApplicationSets. See [[03 - SCM Provider, Pull Request and Other Generators]].

## Example

Ravi moves his 2,000-application instance to webhook-driven detection with a slow safety-net poll. Git changes should appear within seconds through webhooks; the poll catches anything a webhook misses within roughly half an hour; and a monorepo merge that touches hundreds of apps should not hit the repo server all at once.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  timeout.reconciliation: 15m
  timeout.reconciliation.jitter: 5m
  webhook.refresh.jitter: 30s
  webhook.refresh.jitter.threshold: "20"
  webhook.maxPayloadSizeMB: "10"
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  server.webhook.parallelism.limit: "50"
  server.webhook.refresh.workers: "40"
```

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: argocd-secret
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
type: Opaque
stringData:
  webhook.github.secret: replace-with-a-long-random-value
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
  annotations:
    argocd.argoproj.io/manifest-generate-paths: .;../shared
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: apps/checkout/prod
  destination:
    server: https://prod.example.com
    namespace: shop
```

What this does, by the mechanisms above:

- **Periodic checks.** Resyncs every 15 minutes, each app delayed by 0 to 5 minutes; consecutive periodic comparisons are 15 to 20 minutes apart, or 25 to 35 minutes when the expiry check just misses (2T − J to 2T + J). Because `timeout.reconciliation` is now set in `argocd-cm`, the repo server's branch-resolution cache also lives 15 minutes, which is harmless because webhooks bypass it. Both the controller and the repo server must be restarted to pick up the new value.
- **Webhooks.** A push to `main` that changes `apps/checkout/prod/` or `apps/checkout/shared/` refreshes `checkout` within seconds. A push touching only `apps/payments/` does not refresh it, but warms its manifest cache for the new SHA, so its next periodic refresh is cheap.
- **Bulk merges.** If one push matches 300 apps, the first 20 are patched immediately and the other 280 are spread over 30 seconds by 40 refresh workers.
- **Abuse.** Unsigned or wrongly signed GitHub deliveries get `400`; bodies over 10 MB are rejected.

> [!info] Built from `docs/operator-manual/webhook.md`, `docs/operator-manual/argocd-cm.yaml`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/high_availability.md` and `docs/faq.md` at v3.6.3, and the code paths in Under the hood. The Application was validated against the CRD at v3.6.3 by this book's checker; the timings are derived from the code, not measured.

## Under the hood

Periodic path, in the order the code runs:

1. **`cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand`.** Parses `--app-resync`, `--app-resync-jitter` and `--app-hard-resync` from their environment variables, turns a resync of 0 into `time.Hour * 24 * 365 * 100`, and passes the durations to `NewApplicationController` as `statusRefreshTimeout`, `statusRefreshJitter` and `statusHardRefreshTimeout`.
2. **`controller/appcontroller.go`, `newApplicationInformerAndLister`.** Uses `refreshTimeout` (the soft timeout, or the hard one if non-zero and smaller) as the `SharedIndexInformer` resync period.
3. **`applicationEventHandlerFuncs`, `UpdateFunc`.** For resync events (same `ResourceVersion`), computes the random jitter and calls `requestAppRefresh(name, compareWith, &delay)`, which does `appRefreshQueue.AddAfter`. Real updates are enqueued without delay.
4. **`processAppRefreshQueueItem`.** Calls `needRefreshAppStatus`. Precedence inside it: a refresh annotation (level 3) first, then a changed source (level 3), then hard or soft expiry (level 2), then destination, managed namespace metadata or `ignoreDifferences` changes (level 2), then a controller-requested level from `refreshRequestedApps` (cluster events, level 0 or 1). No reason: the item is dropped.
5. **`comparisonExpiry` and `ApplicationStatus.Expired`.** `ReconciledAt == nil` always counts as expired; otherwise `status.ReconciledAt.Add(timeout).Before(time.Now().UTC())`, with a timeout of 0 or less meaning never.
6. **Comparison.** `now := metav1.Now()` is taken before `CompareAppState`; the call passes `noCache = refreshType == hard` and `noRevisionCache = comparisonLevel == CompareWithLatestForceResolve`. After auto-sync, `ReconciledAt = &now` for level 2 and 3.
7. **Repo server.** `reposerver/repository/repository.go` builds the Git client with `git.WithCache(s.cache, !settings.noRevisionCache && !settings.noCache)`; `util/git/client.go` `getRefs` reads or locks the `git-refs|<repo>` Redis entry and, after a real `ls-remote`, writes it back with `revisionCacheExpiration` (`reposerver/cache/cache.go`, `SetGitReferences`).

Webhook path:

1. **`server/server.go`.** Creates the handler with `webhook.NewHandler(...)`, passing parallelism, refresh workers, the payload size limit and the webhook jitter settings read once, and registers `/api/webhook`.
2. **`util/webhook/webhook.go`.** `Handler` (size limit, parser dispatch, status codes, payload channel), `startWorkerPool` and `HandleEvent` (matching, metrics, cache warming), `enqueueRefresh` (threshold and jitter), `startRefreshWorkers` and `processAppRefresh`.
3. **`util/argo/argo.go`, `RefreshApp`.** The annotation merge patch with conflict retries.
4. **Controller.** `IsRefreshRequested` in `pkg/apis/application/v1alpha1/types.go` reads the annotation; `needRefreshAppStatus` selects level 3; `persistReconciliationStatus` removes the annotation with the timestamp test.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A commit takes 3 to 8 minutes to appear, with no webhooks | Normal: periodic gap up to 300 s plus the 3-minute branch-resolution cache | Configure webhooks; use Refresh for urgent checks |
| Changing `timeout.reconciliation` has no effect | The controller and repo server read it from environment variables at startup | Restart the application controller and the repo server |
| Repo server CPU and Git traffic spike every two minutes | All apps re-checked on each resync with little jitter, or `timeout.hard.reconciliation` set short | Longer timeout with webhooks, larger jitter, hard reconciliation off or long |
| Timing alternates between one and two intervals even with jitter 0 | Expiry check races the resync without jitter | Keep a non-zero jitter |
| With `timeout.reconciliation: 0s`, a missed webhook means changes never appear | No periodic Git checks, and branch resolution cached for the default expiration | Use a long interval instead of 0 |
| Webhook deliveries fail with 400 and "Webhook processing failed" | Secret mismatch (or malformed payload) | Same secret in the provider and `argocd-secret`; check the API server log for the HMAC message |
| Deliveries succeed (200) but nothing refreshes | Repo URL, branch or `manifest-generate-paths` does not match; app outside enabled namespaces | Compare the `Received push event` log line with `repoURL` and `targetRevision`; check the annotation's paths |
| Some apps refresh 30 s or more after a webhook | `webhook.refresh.jitter` applies beyond the threshold, or refresh workers are saturated | Intended spreading; raise `server.webhook.refresh.workers` if latency matters |
| 503 "Queue is full, discarding webhook payload" | More than 50,000 payloads pending on that replica | Find the burst source; rely on the periodic refresh; add API server replicas |
| Pushes to a branch also refresh apps pinned to a tag of the same name | The handler does not distinguish branches from tags | Avoid identical branch and tag names |
| Webhook handler slow on a huge monorepo | Cache warming attempted for every unaffected app | `webhookManifestCacheWarmDisabled: "true"` on that repository |
| App drifts in the cluster but Git changes are slow | Expected: cluster events are level 1 and immediate, Git checks are periodic | Webhooks for Git; self-heal for drift ([[07 - Automated Sync, Self-Heal and Prune]]) |

## Debugging

- **Why did the controller refresh?** Controller log: `Refreshing app status (<reason>), level (<n>)` with reasons such as `comparison expired, requesting refresh. reconciledAt: ..., expiry: 2m0s`, `normal refresh requested`, `spec.source differs`, `controller refresh requested`. Then `Reconciliation completed` with `time_ms` and per-step timings.
- **When was Git last compared?** `kubectl -n argocd get application checkout -o jsonpath='{.status.reconciledAt}'`. If it is more than T + J old, the refresh queue is backed up.
- **Queue health:** the controller exposes client-go workqueue metrics, for example `workqueue_depth{name="app_reconciliation_queue"}` and `workqueue_queue_duration_seconds{name="app_reconciliation_queue"}`. `argocd_app_reconcile` is the reconciliation duration histogram.
- **Is Git being called?** Repo server metrics `argocd_git_request_total{repo,request_type}` (`ls-remote` or `fetch`) and `argocd_git_request_duration_seconds`. Few `ls-remote` calls per repository per interval is the revision cache at work.
- **Did the webhook arrive and match?** API server log: `Webhook handler started`, `Received push event repo: ..., revision: ..., touchedHead: ...`, per app `refreshing app from webhook`, then `Requested app '<name>' refresh`. `Ignoring webhook event` means no repository URL was found. `Webhook processing failed: ...` explains a 400. Metrics: `argocd_webhook_requests_total{repo}`, `argocd_webhook_handlers_in_flight`, `argocd_webhook_store_cache_attempts_total{repo,successful}`.
- **Did the annotation land?** `kubectl -n argocd get application checkout -o jsonpath='{.metadata.annotations}'` shortly after a push shows `argocd.argoproj.io/refresh` until the controller removes it.
- **Force a check now:** `argocd app get checkout --refresh` (level 3) or `--hard-refresh`; see [[01 - Refresh, Hard Refresh and Sync]].

## When to use which timing setup

| Situation | Use | Avoid |
|---|---|---|
| Small instance, latency of a few minutes is fine | Defaults | Tuning for its own sake |
| Changes must deploy within seconds | Webhooks with a secret, defaults or a longer poll as safety net | Very short `timeout.reconciliation` |
| Hundreds to thousands of apps | Webhooks, `timeout.reconciliation` of 10 to 30 minutes, generous jitter, `manifest-generate-paths` | Short timeouts and zero jitter |
| Monorepo merges hit many apps at once | `webhook.refresh.jitter` with a threshold, more refresh workers | Letting every app refresh in the same second |
| Sources that change without new commits | A long `timeout.hard.reconciliation`, or manual hard refresh | A short hard timeout on a large instance |
| Air-gapped or webhook-less Git | Defaults or a modest timeout with jitter | `timeout.reconciliation: 0s` |
| Public Argo CD endpoint | Webhook secrets, `webhook.maxPayloadSizeMB` limit, rate limiting at the ingress | Unauthenticated webhooks (no rate limiting exists in the handler, per the docs) |

## Sources

- `argo-cd` `docs/operator-manual/webhook.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/webhook.md
- `argo-cd` `docs/faq.md` at v3.6.3, "How often does Argo CD check for changes to my Git or Helm repository?"
- `argo-cd` `docs/operator-manual/argocd-cm.yaml` at v3.6.3 (`timeout.reconciliation`, `timeout.reconciliation.jitter`, `webhook.refresh.jitter`, `webhook.refresh.jitter.threshold`)
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`server.webhook.parallelism.limit`, `server.webhook.refresh.workers`)
- `argo-cd` `docs/operator-manual/reconcile.md` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md` at v3.6.3, manifest-generate-paths, cache warming metrics and disabling cache warming
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (Source Hydrator: Beta)
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `newApplicationInformerAndLister`, `applicationEventHandlerFuncs`, `requestAppRefresh`, `handleObjectUpdated`, `processAppRefreshQueueItem`, `needRefreshAppStatus`, `comparisonExpiry`, queue names
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3: defaults and `NewCommand`
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go` at v3.6.3: `--webhook-parallelism-limit`, `--webhook-refresh-workers`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationStatus.Expired`, `IsRefreshRequested`
- `argo-cd` `reposerver/cache/cache.go` (`AddCacheFlagsToCmd`, `SetGitReferences`), `reposerver/repository/repository.go` and `util/git/client.go` (`WithCache`, `getRefs`) at v3.6.3
- `argo-cd` `manifests/base/application-controller/argocd-application-controller-statefulset.yaml` and `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3
- `argo-cd` `server/server.go` at v3.6.3: `webhook.NewHandler`, `/api/webhook`
- `argo-cd` `util/webhook/webhook.go` at v3.6.3: `Handler`, `processWebhook`, `HandleEvent`, `affectedRevisionInfo`, `sourceRevisionHasChanged`, `CompareRevisions`, `sourceUsesURL`, `storePreviouslyCachedManifests`, `processAppRefresh`, metrics, `payloadQueueSize`
- `argo-cd` `util/argo/argo.go` at v3.6.3: `RefreshApp`
- `argo-cd` `util/settings/settings.go` at v3.6.3: webhook secret keys, `GetWebhookRefreshJitter`, `GetWebhookRefreshJitterThreshold`, `defaultWebhookRefreshJitterThreshold`
- `argo-cd` `controller/metrics/metrics.go` and `reposerver/metrics/metrics.go` at v3.6.3

## Key takeaways

- The controller compares with Git on refresh annotations and spec changes (level 3), and on periodic expiry (level 2). Cluster events cause cheap level 0 and 1 refreshes that never touch Git or `reconciledAt`.
- Periodic checks come from an informer resync every `timeout.reconciliation`, a random delay up to the jitter, and an expiry check against `reconciledAt`. With defaults, consecutive Git checks are 120 to 300 seconds apart.
- Periodic checks may use the repo server's cached branch resolution (3 minutes by default, or `timeout.reconciliation` when set), so a commit can take longer than one interval to appear. Level-3 refreshes bypass and refresh that cache.
- Timeout settings are read at startup by the controller and the repo server; restart both after changing them. `0` disables periodic Git checks entirely.
- A webhook is a matched, possibly jittered, merge patch of the refresh annotation. It is fast, idempotent and carries no state; lost webhooks are covered by the periodic poll.
- Matching uses the repo URL, the pushed branch or tag (semver constraints allowed) and the changed paths against `manifest-generate-paths`; unaffected apps get their manifest cache warmed for the new commit.
- For scale: webhooks plus a slow, jittered poll, path annotations, webhook refresh jitter, and enough refresh workers.

## Common misconceptions

- **"Argo CD polls every 3 minutes."** It re-checks each app 120 to 300 s after its last check with defaults, and periodic checks may see a branch resolution up to 3 minutes old.
- **"A cluster change resets the poll timer."** Only level 2 and 3 comparisons set `reconciledAt`.
- **"Jitter just adds up to 60 seconds."** Because the expiry check is relative to the previous jittered check, some cycles are skipped, widening the spread.
- **"Webhooks push manifests into Argo CD."** They only patch an annotation; the controller pulls from Git.
- **"Setting `timeout.reconciliation: 0s` makes Argo CD event-driven and safe."** It removes the safety net; a single lost webhook means a change is never seen until someone refreshes.
- **"Changing `webhook.refresh.jitter` applies immediately."** The API server reads it when it starts.

## Self-check questions

1. Which triggers update `status.reconciledAt`, and why does that matter for a busy app whose Pods restart constantly?
2. With `timeout.reconciliation: 300s` and `timeout.reconciliation.jitter: 60s`, what are the possible gaps between two periodic Git comparisons of one app?
3. Asha pushed at 10:00:00. The `git-refs` cache entry for the repo was written at 09:59:58. No webhook is configured. What is the earliest moment a periodic comparison can see her commit with default settings, and why?
4. Why does a manual refresh show Asha's commit immediately even though the periodic comparison a few seconds earlier did not?
5. A GitHub webhook returns 200, the log shows `Received push event`, but `checkout` is not refreshed. List three possible reasons.
6. What happens to webhook events if the API server pod restarts while 1,000 refresh requests are queued?
7. Ravi sets `timeout.reconciliation: 0s`. Which changes will Argo CD still notice on its own, and which not?

> [!success]- Answers
> 1. Only comparisons at level 2 or 3: periodic expiry, refresh annotations (user or webhook), spec changes. Cluster events trigger level 0 or 1 refreshes that do not touch `reconciledAt`, so constant Pod churn does not postpone the periodic Git check.
> 2. If the next resync's random delay exceeds the previous one, 300 to 360 s (T to T + J). Otherwise the next check is skipped and the one after happens 540 to 660 s later (2T − J to 2T + J).
> 3. Not before about 10:02:58, when the cache entry written at 09:59:58 (TTL 3 minutes, because `timeout.reconciliation` is not set in `argocd-cm`) expires; level-2 comparisons before that read the cached refs without her commit. The first periodic comparison of `checkout` after expiry then resolves `main` freshly, which can be up to one comparison gap later.
> 4. A manual refresh sets the refresh annotation, which the controller handles at level 3 (`CompareWithLatestForceResolve`), so the repo server calls `ls-remote` without reading the cache (and writes the fresh result back).
> 5. The app's `targetRevision` is not the pushed branch (or is `HEAD` and the push was not to the default branch); `repoURL` does not match the webhook URL; the changed files are outside the app's `manifest-generate-paths`; the app is in a namespace not enabled for applications. Also possible: the refresh is jittered beyond the threshold and has not fired yet.
> 6. They are lost: the payload channel and refresh queue are in memory. The periodic refresh will detect the changes at the next expiry.
> 7. Cluster drift (watch events, level 1), spec changes to Applications, manual refreshes and webhooks. Not new commits in Git without a webhook or manual refresh, because `comparisonExpiry` never expires and the resync is 100 years.

## Exercises

1. Read `needRefreshAppStatus` and list every reason string it can log, with the comparison level for each. Note the precedence order.
2. Using the gap rule (T to T + J, or 2T − J to 2T + J), work out a timeout and jitter for 5,000 apps on one repo server that can handle about 10 manifest generations per second at steady state, assuming every periodic comparison regenerates. Then explain why the revision and manifest caches make the real load lower.
3. Read `affectedRevisionInfo` for GitHub and GitLab and write down which payload fields become the revision, `touchedHead` and the changed-file list. Predict what happens for a GitHub tag push.
4. Design the webhook configuration for a public Argo CD with three Git providers: secrets, payload limit, ingress rate limiting, and how you would detect that webhooks have silently stopped arriving (hint: compare `argocd_webhook_requests_total` with commit activity).
5. A team wants deploy latency under 30 seconds without webhooks because their Git server cannot reach Argo CD. Explain why lowering `timeout.reconciliation` alone does not achieve it, and propose an alternative design.

## What changed in your mental model?

Before: Argo CD polls Git every 3 minutes, and webhooks make it instant. After: the controller re-checks each Application when an informer resync finds its last Git comparison expired, which with defaults happens 2 to 5 minutes apart, and periodic checks may read a cached branch resolution several minutes old. Webhooks and manual refreshes are level-3 requests that bypass that cache; they are matched by repo, revision and paths, spread by jitter, and expressed as nothing more than an annotation patch. Polling is the safety net, webhooks are the latency path, and the knobs trade freshness against repo-server and Git load.

## Can you explain this to a teammate?

A teammate says "Argo CD is broken: I pushed four minutes ago and it still shows the old commit, but when I click Refresh it updates instantly." In two minutes, explain the resync, jitter and expiry rule, the branch-resolution cache, why Refresh bypasses it, and what you would configure so this stops happening.

## Red-team this design

> To get fast deploys without webhooks, an operator sets `timeout.reconciliation: 10s` and `timeout.reconciliation.jitter: 0s` in `argocd-cm` on an instance with 3,000 apps in one monorepo, and `timeout.hard.reconciliation: 60s` "so Helm dependencies stay fresh". Later they add a GitHub webhook without a secret on the public endpoint, raise `webhook.maxPayloadSizeMB` to 500 "to be safe", and set `webhook.refresh.jitter: 10m` with threshold 0 to protect the repo server. They never restart any component after editing `argocd-cm`.

What can go wrong?

> [!success]- Discussion
> - **No restart:** the controller and repo server read the timeouts from environment variables at startup, and the API server reads the webhook jitter at startup, so none of these changes take effect until the pods restart, at which point all of them land at once.
> - **10 s resync with no jitter:** every 10 s all 3,000 apps are enqueued at the same moment; the queue never drains, and the expiry race makes the cadence erratic anyway. With `timeout.reconciliation` set, the repo server's branch cache drops to 10 s, multiplying `ls-remote` calls against the monorepo.
> - **60 s hard reconciliation:** every app regenerates every manifest without any cache every minute, and the hard timeout also becomes the informer resync period. This alone can saturate the repo server.
> - **Unauthenticated public webhook with a 500 MB limit:** anyone can submit large payloads and trigger refresh storms; the handler has no rate limiting (per the docs). Use a secret, keep the payload limit small, and rate-limit at the ingress.
> - **10-minute webhook jitter with threshold 0:** every webhook refresh, even for a single app, is delayed by up to 10 minutes, which defeats the purpose of webhooks.
> - **Better design:** webhooks with secrets, `manifest-generate-paths` on the monorepo apps, `timeout.reconciliation` of 10 to 30 minutes with generous jitter, hard reconciliation off or hours long, webhook jitter with a threshold of a few dozen apps and a jitter of tens of seconds, enough refresh workers, and a restart of the controller, repo server and API server after the change.

## Common interview and system-design question

*"How quickly does Argo CD detect a change in Git, and how would you make it faster at scale?"* A strong answer separates detection triggers: webhooks and manual refreshes (level 3, bypass the revision cache, seconds), periodic expiry (informer resync every `timeout.reconciliation`, random jitter, and a `reconciledAt` expiry check, giving 120 to 300 s gaps with defaults), and cluster events (immediate, but they only re-diff against existing manifests). It mentions the repo server's cached branch resolution as a second source of delay for periodic checks. For scale it proposes webhooks with secrets, `manifest-generate-paths`, a long jittered safety-net poll, webhook refresh jitter with a threshold, controller processors and repo server capacity sized to the app count, and monitoring of webhook and queue metrics. Strong candidates mention that settings are read at startup, that `0` removes the safety net, and that webhooks only patch an annotation.

## What to build next

Plot `status.reconciledAt` deltas for a few of your apps over a day, or derive them from controller logs, and check them against the 120 to 300 second rule. Then configure webhooks with secrets and `manifest-generate-paths` for your busiest repository. Next, move on to who may do all of this: [[02 Argo CD/04 Projects, RBAC and Multi-Tenancy/_landing]].

**Next:** [[02 Argo CD/04 Projects, RBAC and Multi-Tenancy/_landing]]
