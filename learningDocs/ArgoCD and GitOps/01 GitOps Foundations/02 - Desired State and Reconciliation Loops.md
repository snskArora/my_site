#argocd #gitops #sync #diff

# Desired state and reconciliation loops

> [!abstract] What you will learn
> - What a control loop is, and why Kubernetes builds everything out of them instead of out of scripts and event handlers.
> - The difference between level-based and edge-based logic, and why "edge-triggered behavior must be just an optimization".
> - The `spec` and `status` convention, `observedGeneration`, and what they tell you about whether a loop has caught up.
> - The anatomy of a Kubernetes-style controller: informer, indexer, event handlers, work queue and workers.
> - How Argo CD runs two loops of its own (refresh and operation) on top of the loops inside each cluster, and what wakes each of them.
> - Where the loop can go wrong: missed events, stale caches, sync loops and fights between controllers, and how Argo CD guards against them.

## The problem

Ravi's first deployment tool was a script: on every merge, CI ran `kubectl apply`, waited for the rollout, and posted to chat. It worked until it did not. A CI runner died halfway through a run, leaving half the resources at the new version. A node failure deleted pods between deploys and nothing noticed. A teammate scaled a Deployment by hand and the next run, three days later, silently reverted it in the middle of a traffic peak. Each failure had the same shape: the script acted on an *event* (a merge) and assumed that what it did stayed done.

[[01 - What GitOps Is]] defined principle 4: agents "continuously observe actual system state and attempt to apply the desired state". This chapter explains how such agents are built. The pattern is the control loop, which Kubernetes uses for nearly everything, and Argo CD is itself one more control loop layered on top of the ones already running in each cluster.

## The control loop

The Kubernetes documentation opens its controllers page with a thermostat ([Controllers](https://kubernetes.io/docs/concepts/architecture/controller/), read 2026-11-30):

> In robotics and automation, a _control loop_ is a non-terminating loop that regulates the state of a system.

> When you set the temperature, that's telling the thermostat about your *desired state*. The actual room temperature is the *current state*. The thermostat acts to bring the current state closer to the desired state, by turning equipment on or off.

Every control loop has the same three steps, repeated forever: observe the current state, compare it with the desired state, act to reduce the difference. Nothing in that list mentions what *caused* the difference. The thermostat does not care whether the room cooled because a window opened or because someone changed the setting. That indifference is the core design idea of this chapter.

```mermaid
flowchart LR
    D["Desired state<br/>(spec, Git)"] --> C{"Compare"}
    O["Observe current state<br/>(watch, list)"] --> C
    C -->|"differs"| A["Act<br/>(create, patch, delete)"]
    C -->|"matches"| W["Wait for next trigger"]
    A --> S["Report status"]
    W --> O
    S --> O
```

## Level-based, not edge-based

An *edge* is a change: "replicas went from 2 to 5". A *level* is a value: "replicas is 5". Edge-based logic reacts to the change itself; level-based logic looks at the current value and the target and computes what to do, regardless of how it got there.

The Kubernetes API conventions state the rule for spec and status ([API Conventions, Spec and Status](https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md#spec-and-status), read 2026-11-30):

> The system will drive toward the most recent `spec` regardless of previous versions of that stanza. For example, if a value is changed from 2 to 5 in one PUT and then back down to 3 in another PUT the system is not required to 'touch base' at 5 before changing the `status` to 3. In other words, the system's behavior is *level-based* rather than *edge-based*. This enables robust behavior in the presence of missed intermediate state changes.

The original Kubernetes design principles put it more bluntly ([design-proposals-archive, Principles, Control logic](https://github.com/kubernetes/design-proposals-archive/blob/main/architecture/principles.md#control-logic), read 2026-11-30):

> Functionality must be *level-based*, meaning the system must operate correctly given the desired state and the current/observed state, regardless of how many intermediate state updates may have been missed. Edge-triggered behavior must be just an optimization.

The same section adds: "Assume an open world: continually verify assumptions and gracefully adapt to external events and/or actors."

Why it matters: events get lost. Watches disconnect, processes restart, queues overflow, webhooks fail. An edge-based system that misses an event is wrong until a human notices. A level-based system that misses an event is wrong only until it next looks. Events still matter, but only to make the loop look *sooner*. They never carry information the loop depends on.

| | Edge-based (event-driven) | Level-based (reconciling) |
|---|---|---|
| Input | The change event and its payload | Current desired state and current actual state |
| Missed event | Stays wrong until a human notices | Corrected on the next look (resync) |
| Restart | Must replay or persist events | Just starts comparing again |
| Duplicate event | May act twice (for example deploy twice) | Second run finds nothing to do |
| Typical example | CI job on merge | Kubernetes controllers, Argo CD |

Two properties follow from level-based design. **Idempotence**: running the reconcile function twice with the same inputs has the same effect as running it once, because the second run finds no difference. **Convergence**: if nothing else changes, repeated runs bring actual state closer to desired state until they match. Together they make retries safe, which is why every controller can simply "try again later" on error.

## Spec, status and observedGeneration

Kubernetes objects carry both halves of the loop. The API conventions:

> By convention, the Kubernetes API makes a distinction between the specification of the desired state of an object (a nested object field called `spec`) and the status of the object at the current time (a nested object field called `status`).

and "fields in `status` should be the most recent observations of actual state". Fields in `spec` "should have declarative rather than imperative names and semantics -- they represent the desired state, not actions intended to yield the desired state."

Because status lags spec, a reader needs to know whether a status is about the current spec or an older one. Kubernetes uses two numbers for this. `metadata.generation` is "a sequence number representing a specific generation of the desired state", bumped on spec changes. `status.observedGeneration`, where a resource reports it, "is the `generation` most recently observed by the component responsible for acting upon changes to the desired state of the resource". If `observedGeneration` is lower than `generation`, the controller has not yet acted on the latest spec, and every other status field is stale.

Argo CD relies on exactly this when it judges health. gitops-engine's Deployment health check (`gitops-engine/pkg/health/health_deployment.go`, `getAppsv1DeploymentHealth`, at v3.6.3) begins with `if deployment.Generation <= deployment.Status.ObservedGeneration` and otherwise returns `Progressing` with the message "Waiting for rollout to finish: observed deployment generation less than desired generation". It does not trust the replica counts until the Deployment controller has caught up with the spec.

The conventions also say conditions "are observations and not, themselves, state machines", and "The system is level-based rather than edge-triggered, and should assume an Open World." That is why status is reported as conditions (observations) rather than as a `phase` field that implies a sequence of transitions.

## Anatomy of a controller

Most Kubernetes controllers, including Argo CD's, are built from the same client-go parts (client-go is the official Go client library for Kubernetes). The sample-controller project documents them ([client-go under the hood](https://github.com/kubernetes/sample-controller/blob/master/docs/controller-client-go.md), read 2026-11-30):

- **Reflector**: "watches the Kubernetes API for the specified resource type (kind)", using the list-then-watch pattern, and feeds a queue of changes.
- **Informer**: pops changes off that queue, saves each object in a local cache, and invokes the controller's handlers.
- **Indexer**: the thread-safe local store, keyed by `<namespace>/<name>` (`MetaNamespaceKeyFunc`), with optional extra indexes.
- **Resource event handlers**: "The typical pattern to write these functions is to obtain the dispatched object's key and enqueue that key in a work queue for further processing."
- **Work queue**: "to decouple delivery of an object from its processing".
- **Process item**: worker functions that take a key off the queue and reconcile it, reading the object from the indexer.

```mermaid
flowchart LR
    API["Kubernetes API server"] -->|"list, then watch"| R["Reflector"]
    R --> I["Informer"]
    I --> IDX[("Indexer<br/>local cache")]
    I -->|"add, update, delete"| H["Event handlers"]
    H -->|"enqueue key only"| Q["Work queue<br/>deduplicates keys"]
    Q --> W["Workers<br/>reconcile(key)"]
    IDX -.->|"read current object"| W
    W -->|"create, patch, delete, status"| API
```

Notice the handler enqueues only the *key*, not the event. When a worker picks up `argocd/guestbook-prod`, it reads the current object from the cache and reconciles from scratch. Ten updates to the same object while it waits in the queue collapse into one reconcile. That is level-based design built into the plumbing: the event says "look at this", never "here is what changed".

Informers also have a *resync period*: at that interval they re-deliver every cached object to the update handler even if nothing changed. Resync is the safety net that turns "we missed an event" into "we noticed a bit later".

## Argo CD's loops on top of Kubernetes' loops

Argo CD does not replace the controllers in your cluster. It sits on top of them. Its desired state is the rendered manifests from Git, its actual state is the live objects in the destination cluster, and its action is to create, patch or delete those objects. The Deployment controller, the ReplicaSet controller and the kubelet then run their own loops to turn the objects into running pods.

```mermaid
flowchart TB
    subgraph Argo["Argo CD application controller"]
        G["Desired: manifests rendered from Git at a commit"] --> CMP{"Compare with live objects"}
        CMP -->|"OutOfSync and automated"| APPLY["Apply objects"]
    end
    subgraph K8s["Destination cluster"]
        DEP["Deployment object<br/>spec.replicas: 3"] --> DC{"Deployment controller"}
        DC --> RS["ReplicaSet"] --> RC{"ReplicaSet controller"} --> PODS["Pods"]
        PODS --> KUBELET{"kubelet"} --> CONT["Running containers"]
    end
    APPLY --> DEP
    DEP -.->|"status and observedGeneration feed health"| CMP
```

Two kinds of status come out of this stack, and they answer different questions:

- **Sync status** (`Synced`, `OutOfSync`, `Unknown`) is Argo CD's own loop: do the live objects match the manifests from Git?
- **Health status** (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown`) is a reading of the *inner* loops: have the cluster's controllers finished turning those objects into a working system? ([[09 - Health Assessment and Lua Health Checks]]).

An Application can be `Synced` and `Progressing` at once: Argo CD has applied everything, and the Deployment controller is still rolling pods.

### Two loops inside Argo CD

The application controller runs two separate loops over Applications, each with its own work queue and workers:

| Loop | Queue name | Default workers | What it does | Triggered by |
|---|---|---|---|---|
| Refresh (status) | `app_reconciliation_queue` | 20 (`--status-processors`) | Generate manifests, compare with live state, compute sync and health status, and with automated sync set an operation | Periodic resync, Application spec changes, managed-resource events, refresh requests |
| Operation | `app_operation_processing_queue` | 10 (`--operation-processors`) | Run the operation on the Application: sync (apply, prune, hooks, waves) or deletion | An Application with `operation` set or being deleted |

The split matters. Comparing is cheap and frequent; syncing is slow and must not run twice at once for one app. Automated sync connects them: the refresh loop decides a sync is needed and *writes* an `operation` onto the Application; the operation loop sees that and executes it.

### What wakes the refresh loop

Argo CD compares at different depths depending on what woke it. The levels are a `CompareWith` enum in `controller/appcontroller.go`:

| Level | Name | Meaning (from the code comments) | Typical trigger |
|---|---|---|---|
| 3 | `CompareWithLatestForceResolve` | "Compare live application state against state defined in latest git revision with no resolved revision caching." | User or webhook refresh, `spec.source` changed |
| 2 | `CompareWithLatest` | "Compare live application state against state defined in latest git revision." | Periodic expiry, automated sync turned on |
| 1 | `CompareWithRecent` | "Compare live application state against state defined using revision of most recent comparison." | A managed resource changed in the cluster |
| 0 | `ComparisonWithNothing` | "Skip comparison and only refresh application resources tree" | A non-managed child or orphan changed |

This is the "edge-triggered behavior as an optimization" principle in practice. A watch event on a managed Deployment does not make Argo CD go back to Git: it re-compares against the revision it already has (level 1). Only the periodic expiry and explicit refreshes resolve the branch again (levels 2 and 3). The periodic expiry is the resync safety net, with a default of 120 seconds plus up to 60 seconds of jitter, set by `timeout.reconciliation` and `timeout.reconciliation.jitter` in `argocd-cm` ([[12 - Reconciliation Timing and Webhooks]]).

### Feedback and loop safety

A loop that acts can also loop badly: apply, fail, apply, fail, forever; or fight another controller that keeps changing the same field. The OpenGitOps glossary says actions should be "taken based on policies around feedback from the system and previous reconciliation attempts, in order to reduce deviation over time". Argo CD has several such policies:

- **One automated attempt per revision.** `autoSync` checks `alreadyAttemptedSync`. If the last sync was to the same revision and failed, it does not retry and reports a `SyncError` condition instead; the code comment explains: "We need to ensure that we do not keep Syncing an application in an infinite loop."
- **Retry within an operation.** Automated syncs get `Retry: appv1.RetryStrategy{Limit: 5}` unless `syncPolicy.retry` overrides it.
- **Self-heal backoff.** Re-applying the same revision because of live drift (self-heal) is spaced out with an exponential backoff: controller flags `--self-heal-backoff-timeout-seconds` (default 2), `--self-heal-backoff-factor` (default 3) and `--self-heal-backoff-cap-seconds` (default 300). The automated-sync doc says the retry happens "after self-heal timeout (5 seconds by default)", but at v3.6.3 `--self-heal-timeout-seconds` defaults to 0 and is used only when the backoff is disabled; the code wins ([[07 - Automated Sync, Self-Heal and Prune]]).
- **Work-queue rate limiting.** The controller's queues use a configurable rate limiter, described in the high-availability docs as "To prevent high controller resource usage or sync loops caused either due to misbehaving apps" ([[06 - Performance Tuning]]).
- **Noise filtering.** By default `argocd-cm` ignores `/status` changes on all resources when deciding whether a resource update should trigger a refresh; the shipped comment says "An update will still be sent if the status update causes the health to change." Otherwise every status heartbeat from every controller would wake Argo CD.

## Example

This toy reconciler shows the whole idea in one screen of Python: a deduplicating delayed queue, a watch handler that enqueues only a key, a periodic resync with jitter, and a level-based reconcile function. It has no Kubernetes client; the "cluster" and "Git" are dictionaries, and time is simulated so the scenario is deterministic in shape.

```python
"""Toy level-based reconciler. Illustrative only: dictionaries stand in for Git and the cluster."""
import heapq
import random


class DelayingQueue:
    """Holds each key at most once, released when its ready time has passed."""

    def __init__(self):
        self.heap, self.pending = [], set()

    def add_after(self, key, ready_at):
        if key not in self.pending:
            self.pending.add(key)
            heapq.heappush(self.heap, (ready_at, key))

    def pop_ready(self, now):
        ready = []
        while self.heap and self.heap[0][0] <= now:
            _, key = heapq.heappop(self.heap)
            self.pending.discard(key)
            ready.append(key)
        return ready


class Reconciler:
    def __init__(self, desired, live, resync=120, jitter=60, seed=1):
        self.desired, self.live = desired, live
        self.resync, self.jitter = resync, jitter
        self.queue = DelayingQueue()
        self.status = {}
        self.next_resync = 0
        self.rng = random.Random(seed)

    def on_watch_event(self, name, now):
        # Level-based: the event payload is ignored, only the key is queued.
        self.queue.add_after(name, now)

    def tick(self, now):
        if now >= self.next_resync:
            for name in set(self.desired) | set(self.live):
                self.queue.add_after(name, now + self.rng.uniform(0, self.jitter))
            self.next_resync = now + self.resync
        for name in self.queue.pop_ready(now):
            self.reconcile(name, now)

    def reconcile(self, name, now):
        want, have = self.desired.get(name), self.live.get(name)
        if want is None and have is not None:
            del self.live[name]
            action = "pruned"
        elif want is not None and want != have:
            self.live[name] = dict(want)
            action = "applied"
        else:
            action = "none"
        self.status[name] = {"synced": self.live.get(name) == want, "action": action, "reconciledAt": now}
        print(f"t={now:>3}s {name}: {action}")


desired = {"web": {"replicas": 3, "image": "registry.example.com/web:1.4.2"}}
live = {}
r = Reconciler(desired, live)
for now in range(0, 400, 5):
    if now == 100:
        live["web"]["replicas"] = 5  # a manual edit whose watch event is lost
    if now == 200:
        desired["web"]["image"] = "registry.example.com/web:1.4.3"  # a new commit
        r.on_watch_event("web", now)  # a refresh request, like a webhook
    r.tick(now)
```

What happens, in order:

1. In the first minute, the initial resync queues `web` with a random delay, the reconcile finds nothing live, and applies it.
2. At t=100 the live object is edited, and the event is lost on purpose. Nothing happens immediately.
3. At the t=120 resync, `web` is queued again. Reconcile compares levels, finds `replicas` 5 against 3, and re-applies. The lost event did not matter; it only delayed the fix.
4. At t=200 the desired image changes and a refresh request arrives. The key is queued with no delay, so the new image is applied in the same tick, without waiting for the next resync.
5. Later resyncs find nothing to do and log `none`. Running reconcile again is harmless: idempotence.

Compare with Argo CD: the jittered resync mirrors `timeout.reconciliation` and its jitter, `on_watch_event` mirrors both cluster-cache events and webhook refreshes, and `reconcile` is a drastically simplified `CompareAppState` plus automated sync with self-heal and prune.

> [!info] Built from the controller pattern in the Kubernetes docs and the client-go component description in sample-controller, with defaults (120 s resync, 60 s jitter) from `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3. The program is illustrative and was not executed for this book.

## Under the hood

The application controller's loops in the argo-cd source at v3.6.3, in the order the code runs.

**1. Start-up.** `controller/appcontroller.go`, `(*ApplicationController).Run`: starts the Application and AppProject informers, initialises the live state cache (`ctrl.stateCache.Init()`), waits for the informer caches to sync (`cache.WaitForCacheSync`), starts the cluster cache, and then starts `statusProcessors` goroutines looping on `processAppRefreshQueueItem` and `operationProcessors` goroutines looping on `processAppOperationQueueItem`, plus single workers for the comparison-type queue and the project queue. The defaults of 20 and 10 come from `--status-processors` and `--operation-processors` in `cmd/argocd-application-controller/commands/argocd_application_controller.go`.

**2. The Application informer and its resync.** `newApplicationInformerAndLister` builds a `cache.NewSharedIndexInformer` whose resync period is `refreshTimeout`: the soft refresh timeout, or the hard one if it is set and shorter. Its handlers are `applicationEventHandlerFuncs`:

- `AddFunc` calls `ctrl.appRefreshQueue.AddRateLimited(key)`.
- `UpdateFunc` detects automated sync being switched on (`automatedSyncEnabled`, which raises the level to `CompareWithLatest`), and detects informer resyncs by equal resource versions:

```go
if ctrl.statusRefreshJitter != 0 && oldApp.ResourceVersion == newApp.ResourceVersion {
	// Handler is refreshing the apps, add a random jitter to spread the load and avoid spikes
	jitter := time.Duration(float64(ctrl.statusRefreshJitter) * rand.Float64())
	delay = &jitter
}
```

  It then calls `requestAppRefresh`, and also adds the key to the operation queue if `shouldProcessOperation` is true (an `operation` is set or the app is being deleted).
- `DeleteFunc` adds the key to the refresh queue immediately.

**3. Requests carry a level.** `requestAppRefresh(appName, compareWith, after)`: with both a level and a delay, it puts `<key>/<level>` on `appComparisonTypeRefreshQueue` with `AddAfter`; with only a level, it records the level in the `refreshRequestedApps` map (keeping the maximum of the old and new levels) and adds the key to `appRefreshQueue`. The map is how many requests for one app collapse into one reconcile at the highest requested depth.

**4. Cluster events.** The live state cache (`controller/cache/cache.go`) registers `clusterCache.OnResourceUpdated` for each cluster. `handleResourceUpdated` drops updates where, after the `ignoreResourceUpdates` rules, none of the watched fields changed (the debug log says "Ignoring change of object because none of the watched resource fields have changed"), then calls the controller's `handleObjectUpdated` with the Applications that own or watch the object. `handleObjectUpdated` picks `CompareWithRecent` for a managed resource and `ComparisonWithNothing` otherwise, logs "Requesting app refresh caused by object update" (at Info for managed resources), and calls `requestAppRefresh`. It skips an Application whose own object is the changed one: "This prevents infinite reconciliation loop." Argo CD sets the cluster cache to restart each watch every 10 minutes and to rebuild the whole cache every 12 hours (`clusterCacheWatchResyncDuration` and `clusterCacheResyncDuration` in `controller/cache/cache.go`, overridable with `ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION` and `ARGOCD_CLUSTER_CACHE_RESYNC_DURATION`): the cluster-side resync safety net.

**5. Should we refresh at all?** `processAppRefreshQueueItem` reads the Application from the informer's indexer and calls `needRefreshAppStatus`, which returns a reason or nothing. In order: a refresh annotation (`argocd.argoproj.io/refresh`, set by users and webhooks) gives `CompareWithLatestForceResolve`; `spec.source differs` from what was last synced also forces resolution; then `comparison expired, requesting refresh` (or `requesting hard refresh`) when `comparisonExpiry` says `status.reconciledAt` is older than the timeout; then `spec.destination differs`, `spec.syncPolicy.managedNamespaceMetadata differs`, `spec.ignoreDifferences differs`; and finally `controller refresh requested` from the map in step 3. It logs `Refreshing app status (<reason>), level (<n>)`. With no reason, the worker returns without doing anything: most resync wake-ups end here.

**6. Compare.** For level 0 the worker only rebuilds the resource tree from the cache. Otherwise it validates conditions (`refreshAppConditions`), picks revisions (for `CompareWithRecent`, `app.Status.Sync.Revision` instead of `targetRevision`, so no Git resolution), and calls `appStateManager.CompareAppState` (`controller/state.go`). That calls `GetRepoObjs` (manifests from the repo-server), `liveStateCache.GetManagedLiveObjs`, gitops-engine's `sync.Reconcile` to pair targets with live objects, `argodiff.StateDiffs` to diff them, and `setApplicationHealth`. When manifest generation fails, `CompareAppState` returns `ErrCompareStateRepo` if the error is new or still within `--repo-error-grace-period-seconds` (default 180) and the refresh is not a level 3 one; the worker then logs "Ignoring temporary failed attempt to compare app state against repo" and leaves the status alone, so a brief Git hiccup does not flip every app to `Unknown`. After the grace period the app gets a `ComparisonError` condition and sync status `Unknown`.

**7. Decide to act.** If no sync window blocks it, the worker calls `autoSync`. It returns early ("Skipping auto-sync: ...") unless automated sync is enabled, no operation is running, the app is not being deleted, and the status is `OutOfSync`. With automated prune on, it refuses to sync when every resource would be pruned and `allowEmpty` is false ("auto-sync will wipe out all resources"). Otherwise it writes the operation with `argo.SetAppOperation` and logs `Initiated automated sync to '<revision>'`.

**8. Persist status.** The worker sets `status.sync`, `status.health`, `status.resources` and `status.reconciledAt`, then writes them with a JSON merge patch (`persistAppStatus`, through `PatchAppWithWriteBack`, which also writes the result back into the informer cache). `reconciledAt` is updated only `if app.Status.ReconciledAt == nil || comparisonLevel >= CompareWithLatest`: an event-driven `CompareWithRecent` pass does not reset the periodic timer, so Argo CD still goes back to Git on schedule. Unlike the API conventions' advice, the Application CRD declares `subresources: {}` (`manifests/crds/application-crd.yaml`), so there is no separate `/status` subresource: spec and status are written to the same resource and share one RBAC scope.

**9. The operation loop.** `processAppOperationQueueItem` does not trust the informer when an operation is pending: "we cannot rely on informer since it might have stale data", so it fetches the Application fresh from the API server before calling `processRequestedAppOperation`. That calls `appStateManager.SyncAppState` (`controller/sync.go`), which runs its own `CompareAppState` and then gitops-engine's `sync.NewSyncContext(...)` and `syncCtx.Sync(ctx)`. While the operation is running, the app is requeued at most every 30 seconds (`appOperationMaxRequeueInterval`) and within 5 seconds of a managed resource changing (`appOperationRequeueDelay`). When it finishes, the controller requests a refresh: `CompareWithLatest` for automated operations ("Do not force revision resolution on automated operations because this would cause excessive Ls-Remote requests on monorepo commits") and `CompareWithLatestForceResolve` for manual ones.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| App flips between `Synced` and `OutOfSync` every few seconds, sync count climbs | Two controllers fight over a field: Argo CD sets it from Git, another controller (an autoscaler, a mutating webhook, an operator) changes it | Stop declaring the field in Git, or tell Argo CD to ignore it ([[03 - Diff Customization and ignoreDifferences]]) |
| Change in Git not picked up for several minutes | Periodic refresh is the only trigger (no webhook), and the resync plus jitter has not come round yet | Configure webhooks, or request a refresh; see [[12 - Reconciliation Timing and Webhooks]] |
| Automated sync stops retrying after a failure | `alreadyAttemptedSync`: same revision, last attempt failed; the app shows a `SyncError` condition "Failed last sync attempt to ..." | Fix the cause and push a new commit, or sync manually |
| Live drift not corrected although automated sync is on | `selfHeal` off: "Skipping auto-sync: most recent sync already to ..." | Enable `selfHeal`, or accept the drift deliberately |
| App stays `Progressing` long after a sync | Inner loop has not converged: `observedGeneration` behind `generation`, pods not ready, or a progress deadline | Look at the workload's own status and events; Argo CD only reports it |
| Controller CPU high and refresh queue always busy | Too many events: a noisy resource without `ignoreResourceUpdates`, or a very short `timeout.reconciliation` | Add `ignoreResourceUpdates` rules, raise the timeout, add jitter ([[06 - Performance Tuning]]) |
| Apps turn `Unknown` with a `ComparisonError` condition ("Failed to load target state: ...") during a Git outage | Repository errors lasted longer than the grace period, or a level 3 (forced) refresh hit the error | Fix repository access; for non-forced refreshes the controller ignores repository errors for `--repo-error-grace-period-seconds` (default 180: resync plus jitter) |

## Debugging

- **Why did it refresh?** Controller logs `Refreshing app status (<reason>), level (<n>)` name the reason (`comparison expired, requesting refresh`, `normal refresh requested`, `spec.source differs`, `controller refresh requested` and so on). Each refresh ends with `Reconciliation completed` and timing fields such as `time_ms`, `compare_app_state_ms` and `auto_sync_ms`.
- **What woke it from the cluster?** `Requesting app refresh caused by object update` with `kind`, `name` and `namespace` fields (Info level for managed resources, Debug for others).
- **Is the loop keeping up?** Metric `argocd_app_reconcile` is a histogram of reconcile duration, labelled `namespace` and `dest_server`, with buckets 0.25 to 16 seconds. `argocd_cluster_events_total` counts cluster watch events by group and kind; a kind that dominates is a candidate for `ignoreResourceUpdates`.
- **When did it last go to Git?** `kubectl get application <app> -n argocd -o jsonpath='{.status.reconciledAt}'`. If this is older than `timeout.reconciliation` plus jitter by a wide margin, the refresh queue is backed up or the controller shard that owns the app is unhealthy.
- **Did automated sync act?** `Initiated automated sync to '<revision>'`, or the reason it did not: `Skipping auto-sync: application status is Synced`, `... another operation is in progress`, `... need to prune extra resources only but automated prune is disabled`, `... already attempted sync to ... with timeout ... (retrying in ...)`.
- **Force a look now.** `argocd app get <app> --refresh` (level 3, normal refresh) or `--hard-refresh` (also bypasses the manifest cache).

## When to use level-based reconciliation

| Need | Level-based loop | Edge-based handler |
|---|---|---|
| Keep a long-lived resource matching a declaration | Yes: the reason loops exist | Fragile: any missed event leaves it wrong |
| React within milliseconds | Use events to trigger the loop sooner | Natural fit, but still reconcile as a backstop |
| Perform a one-time action (send a notification, run a migration once) | Poor fit: needs extra state to avoid repeating | Natural fit; make it idempotent anyway |
| Survive restarts and network partitions | Yes: just compare again | Needs durable event storage and replay |
| Coexist with other controllers on the same objects | Yes, if each owns distinct fields | Hard to reason about |
| Very large fleets | Yes, with jitter, rate limits and sharding | Event storms become outages |

## Sources

- Kubernetes documentation, Controllers: https://kubernetes.io/docs/concepts/architecture/controller/ (source fetched from kubernetes/website `main`, read 2026-11-30)
- Kubernetes API Conventions, Spec and Status, Typical status properties, Metadata: https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md (read 2026-11-30)
- Kubernetes design-proposals-archive, Principles, Control logic: https://github.com/kubernetes/design-proposals-archive/blob/main/architecture/principles.md (read 2026-11-30)
- sample-controller, client-go under the hood: https://github.com/kubernetes/sample-controller/blob/master/docs/controller-client-go.md (read 2026-11-30)
- OpenGitOps, GitOps Glossary v1.0.0 (Reconciliation, Feedback): https://github.com/open-gitops/documents/blob/v1.0.0/GLOSSARY.md (read 2026-11-30)
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `CompareWith`, `Run`, `newApplicationInformerAndLister`, `applicationEventHandlerFuncs`, `requestAppRefresh`, `handleObjectUpdated`, `processAppRefreshQueueItem`, `needRefreshAppStatus`, `comparisonExpiry`, `autoSync`, `alreadyAttemptedSync`, `persistAppStatus`, `processAppOperationQueueItem`, `processRequestedAppOperation`: https://github.com/argoproj/argo-cd/blob/v3.6.3/controller/appcontroller.go
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`
- `argo-cd` `controller/cache/cache.go` at v3.6.3: `handleResourceUpdated`, `clusterCacheResyncDuration`, `clusterCacheWatchResyncDuration`
- `argo-cd` `controller/metrics/metrics.go` at v3.6.3: `argocd_app_reconcile`, `argocd_cluster_events_total`
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3: resync, jitter, processor and self-heal flag defaults
- `argo-cd` `manifests/base/config/argocd-cm.yaml` and `docs/operator-manual/argocd-cm.yaml` at v3.6.3: `ignoreResourceUpdates` defaults, `timeout.reconciliation`
- `argo-cd` `manifests/crds/application-crd.yaml` at v3.6.3: `subresources: {}`
- `argo-cd` `docs/user-guide/auto_sync.md` and `docs/operator-manual/high_availability.md` at v3.6.3
- `argo-cd` `gitops-engine/pkg/health/health_deployment.go` at v3.6.3: `getAppsv1DeploymentHealth`

## Key takeaways

- A control loop observes, compares and acts, forever, and does not care what caused a difference.
- Level-based logic works from current desired and actual state; events only make it look sooner. Missed events delay correctness instead of breaking it.
- Idempotence and convergence make retries safe, which is why controllers can always "try again later".
- `status` lags `spec`; `observedGeneration` tells you whether a status is about the current spec. Argo CD's Deployment health check depends on it.
- Controllers enqueue keys, not events, and reconcile from a local cache. Resync periods are the safety net for lost events.
- Argo CD is a loop on top of the cluster's loops: sync status describes Argo CD's loop, health status describes the inner ones.
- Argo CD runs a refresh loop (20 workers by default) and an operation loop (10 by default). Automated sync connects them by writing an `operation`.
- Cluster events trigger cheap `CompareWithRecent` passes against the already-resolved revision; only the periodic expiry and explicit refreshes go back to Git.

## Common misconceptions

- **"Argo CD watches Git."** It does not hold a connection to Git. It re-resolves the revision when a refresh is due or requested, and webhooks only request a refresh sooner.
- **"Every cluster event makes Argo CD regenerate manifests."** Managed-resource events trigger `CompareWithRecent`, which reuses the revision from the last comparison.
- **"Synced means the application works."** Synced only means the objects match Git. Health tells you whether the inner loops have converged.
- **"Edge-triggered is faster, so it is better."** Use events for speed, but keep the level-based loop. Without it, every missed event becomes a permanent error.
- **"A loop that keeps syncing is doing its job."** Repeated syncs of the same revision usually mean two controllers are fighting over a field.
- **"Status is written through a status subresource like built-in types."** The Application CRD has `subresources: {}`; status is patched on the main resource.

## Self-check questions

1. In your own words, why does the design principle say "Edge-triggered behavior must be just an optimization"?
2. A Deployment shows `generation: 7` and `status.observedGeneration: 6`. What can you conclude about its other status fields, and what does Argo CD report as health?
3. Why does a client-go event handler enqueue only the object's key instead of the event?
4. A managed ConfigMap is edited by hand. Which comparison level does Argo CD use, does it contact Git, and does `status.reconciledAt` change?
5. Automated sync failed on commit `abc123` and nothing has changed since. What does `autoSync` do on the next refresh, and why?
6. What is the difference between the refresh loop and the operation loop, and why does the operation loop fetch the Application from the API server instead of the informer cache?

> [!success]- Answers
> 1. Because events can be lost, duplicated or reordered. If correctness depends on them, any loss leaves the system wrong. If the system is correct given only desired and observed state, events can only make it react sooner, and a lost event costs only delay.
> 2. The Deployment controller has not yet acted on the latest spec, so the replica counts and conditions describe generation 6. gitops-engine's `getAppsv1DeploymentHealth` returns `Progressing` with "Waiting for rollout to finish: observed deployment generation less than desired generation".
> 3. So the worker always reconciles from the current object in the cache, and many events for the same object collapse into one reconcile while the key waits in the queue. The event payload is never trusted as the source of truth.
> 4. `CompareWithRecent` (level 1), set by `handleObjectUpdated` for managed resources. It compares against `status.sync.revision` without resolving the branch again, so it uses the revision it already has. That revision is a commit SHA, and the repo-server's `lsRemote` returns a SHA without listing remote refs (`IsCommitSHA`); manifests then normally come from the repo-server's cache for that SHA. `status.reconciledAt` is not updated, because it changes only for `CompareWithLatest` or higher, or when it was never set.
> 5. `alreadyAttemptedSync` reports the revision was already attempted and the phase was not successful, so it logs "Skipping auto-sync: failed previous sync attempt to ..." and returns a `SyncError` condition. This prevents an infinite apply-fail loop. A new commit, a source change or a manual sync is needed.
> 6. The refresh loop compares and updates status (and may write an operation); the operation loop executes operations (sync, deletion). Operations are written by both the API server and the controller, and acting on a stale copy could start an unneeded or duplicate sync, so it reads the latest version first, as the code comment says.

## Exercises

1. Read `needRefreshAppStatus` at v3.6.3 and draw a flowchart of its decision order. Predict the reason string for: a user clicks Refresh; `targetRevision` is edited; nothing happens for five minutes.
2. In the toy reconciler, change `on_watch_event` so it applies the event payload directly instead of queuing the key, and add a second, out-of-order event. Explain in writing how the system ends up wrong and why the resync still rescues it.
3. Find a resource type in your environment (or in Argo CD's default `argocd-cm`) that updates its own status constantly. Explain what would happen to the refresh queue if `resource.customizations.ignoreResourceUpdates.all` were removed.
4. Design an alert that detects two controllers fighting over a field, using only `argocd_app_sync_total` and the `Initiated automated sync` log line. State the threshold and why.
5. Compare `getAppsv1DeploymentHealth` with `kubectl rollout status` behaviour described in its source comment. Why would a health check that ignored `observedGeneration` report `Healthy` immediately after a sync?

## What changed in your mental model?

Before: a deployment tool runs when something happens, and what it did stays done. After: a GitOps agent is a loop that keeps comparing two levels and acting on the difference. Events only shorten the wait. Argo CD is one loop stacked on the cluster's own loops; sync status describes its loop and health describes theirs. Inside Argo CD, a refresh loop observes at different depths depending on what woke it, and an operation loop acts, with guards that stop it from looping forever.

## Can you explain this to a teammate?

A teammate proposes replacing Argo CD's periodic refresh with "pure webhooks, so we stop polling Git". Explain in two minutes what the periodic refresh is a safety net for, what happens when a webhook delivery fails, and which cheaper knobs (jitter, longer timeout, webhooks in addition) get most of the benefit without losing the safety net.

## Red-team this design

> To cut load, the platform team sets `timeout.reconciliation: 0s` (disabling periodic refresh) and relies on Git webhooks. They also add `ignoreResourceUpdates` rules that ignore every field of every Deployment, because Deployments "change constantly". A homegrown operator sets `spec.replicas` on Deployments based on queue length, while the same field is declared in Git, with self-heal on. The operator's own reconcile function is written as an event handler that scales by the delta in each event.

What can go wrong?

> [!success]- Discussion
> - **No periodic refresh:** any missed webhook (provider outage, network blip, Argo CD restart during delivery) leaves apps on old revisions until someone notices. Keep the periodic refresh, perhaps longer, and treat webhooks as the optimization.
> - **Ignoring all Deployment fields:** live edits to Deployments no longer trigger refreshes, so self-heal only acts at periodic refresh, and with periodic refresh disabled, never. Ignore only fields that churn (status, specific annotations).
> - **Two writers on `spec.replicas`:** Argo CD sets it from Git, the operator changes it, self-heal reverts it, and the loop repeats with backoff. Remove `replicas` from Git or ignore it in the diff, and give the field one owner.
> - **Delta-based operator:** an edge-based reconcile that scales by "the delta in each event" drifts permanently after one lost or duplicated event. Rewrite it to compute desired replicas from the current queue length (level-based).
> - **Combined effect:** with refresh disabled and Deployments ignored, Argo CD's view of the cluster can be stale indefinitely, and its `Synced` status stops meaning anything.

## Common interview and system-design question

*"Design a controller that keeps cloud DNS records in sync with Kubernetes Services. How do you make it reliable?"* A strong answer uses a level-based reconcile: watch Services through an informer, enqueue keys, and in the worker read the current Service and the current DNS records and converge them, creating, updating and deleting as needed. Reconcile must be idempotent and safe to retry; failures requeue with backoff. A periodic resync catches missed events and out-of-band changes to DNS. Ownership is marked (for example a TXT record or tag) so the controller deletes only records it created. Strong candidates mention status reporting with conditions and `observedGeneration`, rate limiting against the DNS API, jitter to avoid thundering herds after restarts, leader election for a single active writer, and how to avoid fighting another controller that manages the same zone.

## What to build next

Read [[03 - Push vs Pull Delivery]], which asks who runs the loop and where: a pipeline that pushes into the cluster, or an agent that pulls from Git. It also shows why Argo CD's webhooks are pushed notifications that trigger a pull.

**Next:** [[03 - Push vs Pull Delivery]]
