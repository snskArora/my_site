#argocd #operations #troubleshooting

# The troubleshooting playbook

> [!abstract] What you will learn
> - A fixed first-five-minutes routine: the four status fields that tell you which part of Argo CD to suspect before you open a single log.
> - How to read an Argo CD error message by its layers (controller prefix, source number, gRPC code, repo server text), so you know which component wrote each part.
> - Which component owns which symptom, which workload's logs to read, and which log lines, events and metrics confirm it, all verified in the v3.6.3 source.
> - Symptom-by-symptom playbooks: `Unknown` status, `InvalidSpecError`, `OutOfSync` that never clears, failed and stuck syncs, auto-sync that does nothing, health stuck `Progressing`, slow change detection, silent applications, stuck deletions, access errors and cluster-wide outages. Each one links to the chapter that explains the cause in depth.
> - Why an application that Argo CD ignores produces no log line at all, and how to tell the filters apart.
> - Which `argocd` and `argocd admin` commands reproduce a problem outside the controller, and what each one can and cannot tell you.

## The problem

Ravi gets a message from Asha at 16:40: "guestbook is broken in Argo CD". That sentence can mean a dozen different things. The UI may show `Unknown` because the repo server cannot render a chart. It may show `OutOfSync` forever because an admission webhook adds a field. A sync may sit in `Running` because a hook Job waits for an image that does not exist. Or the application may show nothing new at all because it lives in a namespace the controller does not watch. Each of these lives in a different component, with different logs and a different fix.

The chapters before this one explain each mechanism in depth, and each one ends with a failure-mode table. What they do not give you is the route from a vague symptom to the right chapter. This chapter is that route. It is organised by what you *see*, not by component. For every symptom it tells you what to look at first, what the evidence means, and where the full explanation lives. Every error message and log line it quotes exists verbatim in the Argo CD source at v3.6.3. Where a message is assembled from several parts at run time, the chapter says so and names the parts.

## The first five minutes

Almost every Argo CD problem leaves its first trace in four fields on the Application. Read them before anything else, with `argocd app get guestbook` or `kubectl get application guestbook -n argocd -o yaml`.

| Field | What it answers | Who writes it |
|---|---|---|
| `status.sync.status` (`Synced`, `OutOfSync`, `Unknown`) | Did the last *comparison* of Git and cluster succeed, and do they match? | Controller, on every refresh |
| `status.health.status` (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown`) | What state are the live resources in? | Controller, on every refresh |
| `status.conditions` | What went wrong that is not a resource state: spec errors, comparison errors, auto-sync errors, warnings | Controller (and the API server on validation) |
| `status.operationState` (`phase`, `message`) | What happened to the last *sync or deletion operation*? | Controller's operation worker |

Two more fields complete the picture: `status.reconciledAt` (when the controller last compared this app) and the `argocd.argoproj.io/refresh` annotation (a refresh that was requested and not yet processed). The difference between sync status and operation state is the one most people blur: a sync can end `Succeeded` while sync status says `OutOfSync`, and an app can be `Synced` with no operation ever having run ([[01 - Refresh, Hard Refresh and Sync]]).

Condition types are a fixed list (`ApplicationConditionType` in `pkg/apis/application/v1alpha1/types.go`). The suffix tells you the severity: `IsError()` is literally `strings.HasSuffix(condition.Type, "Error")`.

| Condition | Meaning in one line | Start in |
|---|---|---|
| `InvalidSpecError` | The spec or its project does not allow this app (missing project, repository or destination not permitted, destination cannot be resolved) | [[01 - AppProjects]], [[02 - The Application Resource End to End]] |
| `ComparisonError` | The controller could not compute the comparison (manifests, live state, diff or health failed) | [[04 - The Repo Server]], [[02 - How Diffing Works]] |
| `SyncError` | Auto-sync refused or failed to start | [[07 - Automated Sync, Self-Heal and Prune]] |
| `DeletionError` | Cascade deletion of the app's resources failed | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `UnknownError` | Anything else, including a status too large to persist | [[05 - The Application Controller]] |
| `SharedResourceWarning` | A live object is tracked by two applications | [[04 - Resource Tracking]] |
| `RepeatedResourceWarning` | The rendered manifests contain the same object twice | [[06 - Multiple Sources]] |
| `ExcludedResourceWarning` | A rendered object is excluded, or filtered out by a resource selector, in the settings | [[06 - The Cluster Cache]] |
| `OrphanedResourceWarning` | Orphan monitoring found unmanaged objects in the destination namespace | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |

Combine the fields and most problems sort themselves into one branch of this flowchart.

```mermaid
flowchart TD
    S["Something looks wrong"] --> A{"reconciledAt recent and refresh annotation gone?"}
    A -->|"no"| SIL["Silent app: filters, shard, controller health"]
    A -->|"yes"| C{"Error condition present?"}
    C -->|"InvalidSpecError"| SPEC["Project, repo or destination permissions"]
    C -->|"ComparisonError"| CMP{"Which prefix?"}
    CMP -->|"Failed to load target state"| RS["Repo server: render, Git, credentials"]
    CMP -->|"Failed to load live state"| CC["Cluster cache: connectivity, RBAC"]
    CMP -->|"Failed to compare or error setting app health"| DH["Diff settings or Lua health"]
    C -->|"SyncError"| AS["Auto-sync gate"]
    C -->|"DeletionError"| DEL["Deletion and finalizers"]
    C -->|"none"| O{"Operation phase?"}
    O -->|"Running for long"| RUN["Waves, hooks, health waits, windows"]
    O -->|"Failed or Error"| FAIL["Apply errors, refused operation"]
    O -->|"Succeeded or none"| ST{"Sync and health?"}
    ST -->|"OutOfSync"| DIFF["Diff: mutated or defaulted fields"]
    ST -->|"Progressing or Degraded"| HL["Health checks and live resources"]
    ST -->|"Synced and Healthy"| GIT["Not detected yet: polling, webhooks, caches"]
```

## Reading an error message by its layers

Argo CD error messages are wrapped as they travel from the component that failed to the status field you read. Each layer is added by a different piece of code, so the layers tell you where to look. Take a manifest generation failure as it appears in a `ComparisonError`. The text below is assembled from four format strings in the source, not captured from a run:

```text
Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = apps/guestbook: app path does not exist
```

| Layer | Text | Added by |
|---|---|---|
| 1 | `Failed to load target state: ` | `CompareAppState` in `controller/state.go`: the controller could not get the desired state |
| 2 | `failed to generate manifest for source 1 of 1: ` | `GetRepoObjs` in `controller/state.go`: which source of a (possibly multi-source) Application failed |
| 3 | `rpc error: code = Unknown desc = ` | The gRPC library: the call to the repo server returned an error. The code matters: `Unknown` is an error inside the repo server, `DeadlineExceeded` is the controller giving up waiting, `Unavailable` is a connection problem |
| 4 | `apps/guestbook: app path does not exist` | The repo server itself (`util/app/path/path.go`, `ErrMessageAppPathDoesNotExist`, prefixed with the path) |

Layer 4 is the real cause; everything before it is the route it took. Three variations are worth recognising:

- **`Manifest generation error (cached): ...`** in place of layer 4 means the repo server has stopped trying. After repeated failures it serves the stored error without regenerating (`cachedManifestGenerationPrefix` in `reposerver/repository/repository.go`). Fixing the cause is not enough: hard refresh to make it try again ([[04 - The Repo Server]]).
- **`context deadline exceeded`** (Go's standard text for an expired context) as the description means the render took longer than the caller's repo server timeout. The repo server may still be working; look at its logs for the same application.
- **`failed to connect to repo server: ...`** from `GetRepoObjs` means the controller never reached the repo server at all: Service, NetworkPolicy, TLS ([[01 - Argo CD Architecture Overview]]).

Operation messages are layered the same way. `one or more objects failed to apply, reason: <message>` comes from `executeSyncFailPhase` in `gitops-engine/pkg/sync/sync_context.go`, and the text after `reason:` is the Kubernetes API server's own rejection, joined with commas when several resources failed.

## Which component owns the symptom

Once the four fields point at an area, this table tells you which workload's logs to read. Workload names are those in `manifests/install.yaml` at v3.6.3.

| Area | Workload | What its logs tell you |
|---|---|---|
| Comparison, sync, health, auto-sync, deletion | StatefulSet `argocd-application-controller` | `Refreshing app status (...)`, `Reconciliation completed`, `Skipping auto-sync: ...`, `Sync prevented by sync window`, `N objects remaining for deletion` |
| Rendering, Git, Helm and OCI fetches | Deployment `argocd-repo-server` (and any CMP sidecar containers in the same pod) | `manifest cache hit`, `setting manifests cache`, `setting manifests cache (error)`, Git and tool errors |
| UI, CLI, API, login, RBAC, webhooks | Deployment `argocd-server` | `Requested app '<name>' refresh`, webhook `Received push event`, permission and token errors |
| SSO through Dex | Deployment `argocd-dex-server` | Connector and callback errors |
| Caches shared by all three | `argocd-redis` (Deployment, or the HA StatefulSet and HAProxy) | Authentication and memory errors |
| Generated Applications | Deployment `argocd-applicationset-controller` | Generator and template errors ([[01 - ApplicationSet Controller Architecture]]) |
| Notifications | Deployment `argocd-notifications-controller` | Trigger and delivery errors ([[02 - Notifications Internals and Troubleshooting]]) |
| Hydrated manifests (only with a `*-with-hydrator` install) | `argocd-commit-server` | Clone, commit, push and signing errors ([[08 - The Commit Server]]) |

Log verbosity is set per component in `argocd-cmd-params-cm` (`controller.log.level`, `reposerver.log.level`, `server.log.level`, and the matching keys for the other components, in `docs/operator-manual/argocd-cmd-params-cm.yaml`). These keys reach the containers as environment variables, so a change needs a restart of that workload ([[09 - Configuration Surfaces]]). Several of the most useful decisions, such as why the diff cache was used or why an app was skipped, are logged only at `debug`. Log fields and tracing are covered in [[04 - Logs, Tracing and Observability]].

## Symptom playbooks

Each playbook gives the evidence to collect, what it means, and where the full treatment lives. They assume you have already read the four fields.

### Sync status `Unknown`

`Unknown` sync status has two sources, and they look different.

- **Health is also `Unknown`, the resource tree is empty, and the condition is `InvalidSpecError` (or `UnknownError`).** `refreshAppConditions` in `controller/appcontroller.go` failed: the project or the spec's permissions. The controller sets both statuses to `Unknown`, writes an empty resource tree and stops the refresh there. No manifests were generated. Go to the next playbook.
- **A `ComparisonError` condition is present.** `CompareAppState` failed somewhere and set `syncCode = Unknown` because it could not load objects. Read the prefix:

| Prefix of the `ComparisonError` message | Failing step | Where to go |
|---|---|---|
| `Failed to load target state: ` | Getting manifests from the repo server | Read layer 4. Path and tool detection: [[01 - Application Sources and Tool Detection]]. Credentials and certificates: [[08 - Private Repositories and Credential Templates]]. Tool-specific errors: [[03 - Kustomize in Argo CD]], [[04 - Helm in Argo CD]], [[05 - OCI Sources]], [[07 - Config Management Plugins]]. Timeouts and the error cache: [[04 - The Repo Server]] |
| `Failed to normalize target state: ` | Preparing rendered objects (tracking metadata, namespaces) | [[04 - Resource Tracking]] |
| `Failed to load live state: ` | Reading live objects from the cluster cache | [[06 - The Cluster Cache]], [[01 - Cluster Management and Credentials]] |
| `Failed to compare desired state to live state: ` | The diff itself | [[02 - How Diffing Works]]; for server-side diff, the dry-run apply message such as `error running server side apply in dryrun mode` |
| `error setting app health: ` | A Lua health check failed | [[09 - Health Assessment and Lua Health Checks]] |

A `Failed to load target state` error does not always appear at once. For timer-driven refreshes, the controller ignores repository errors for a grace period (`--repo-error-grace-period-seconds`, default 180) and keeps the last status; a user refresh skips that grace and surfaces the error immediately. So "it turned `Unknown` the moment I clicked Refresh" during a Git outage is expected ([[01 - Refresh, Hard Refresh and Sync]]).

The fastest way to reproduce a render failure is to ask the repo server for the same manifests outside the controller: `argocd app manifests guestbook` (source `git` is the default) returns the generation error directly, and `--revision` lets you test a different commit. To test a fix before pushing, `argocd app manifests guestbook --local <path>` renders a local directory with the CLI's own tools, which may differ in version from the repo server's.

### `InvalidSpecError`

The message is the diagnosis; it comes from `ValidatePermissions` and friends in `util/argo/argo.go` or from `projectErrorToCondition` in `controller/appcontroller.go`. The common ones:

| Message (format string at v3.6.3) | Cause | Go to |
|---|---|---|
| `Application referencing project %s which does not exist` | `spec.project` names a missing AppProject | [[01 - AppProjects]] |
| `application '%s' in namespace '%s' is not permitted to use project '%s'` | The app lives outside the control-plane namespace and the project's `sourceNamespaces` does not include it | [[05 - Applications in Any Namespace]] |
| `application repo %s is not permitted in project '%s'` | `repoURL` (or a `ref` source) not in the project's `sourceRepos` | [[01 - AppProjects]], [[06 - Multiple Sources]] |
| `application destination server '%s' and namespace '%s' do not match any of the allowed destinations in project '%s'` | Destination not in the project's `destinations` | [[01 - AppProjects]] |
| `Unable to get cluster: %v` | `destination.name` or `destination.server` does not resolve to a registered cluster | [[01 - Cluster Management and Credentials]] |
| `Namespace for %s %s is missing.` | A namespaced object rendered without a namespace and the Application has no `destination.namespace` | [[02 - The Application Resource End to End]] |

`InvalidSpecError` blocks everything downstream. `SyncAppState` in `controller/sync.go` refuses to run any operation while a `ComparisonError` or `InvalidSpecError` condition exists: the operation ends in phase `Error` with the conditions as its message. Fix the spec first; syncing harder does nothing.

### `OutOfSync` that never clears

The app syncs successfully and turns `OutOfSync` again, or never turns `Synced` at all. The comparison is working; it just finds a difference. Find the field first: `argocd app diff guestbook` or the diff view in the UI. Then match the field to a cause.

| What the diff shows | Usual cause | Go to |
|---|---|---|
| A field that a controller or webhook writes (replicas under an HPA, injected sidecars, a CA bundle) | Another writer owns the field | [[03 - Diff Customization and ignoreDifferences]], and `RespectIgnoreDifferences=true` from [[05 - Sync Options]] if sync keeps resetting it |
| Quantities or durations written differently (`1000m` versus `1`) | Normalisation by the API server; custom resources are not re-marshalled | [[02 - How Diffing Works]] (`knownTypeFields`) |
| CRD or API defaults | Client-side diff cannot know them | Server-side diff, [[02 - How Diffing Works]] |
| A whole object present only in Git | It is excluded or filtered by a resource selector, so there is no live state (`ExcludedResourceWarning`) | [[06 - The Cluster Cache]] |
| An object present only live, marked for pruning | Removed from Git but auto-sync prune is off, or it carries `Prune=false` | [[07 - Automated Sync, Self-Heal and Prune]], [[05 - Sync Options]] |
| Labels, or ownership flipping between two apps (`SharedResourceWarning`) | Two applications track the same object, or label tracking collides with a tool's labels | [[04 - Resource Tracking]] |
| Namespace metadata | `managedNamespaceMetadata` changed | [[05 - Sync Options]] |

If the CLI and the UI disagree, trust the controller's status: the CLI's client-side diff hard-codes some settings differently ([[02 - How Diffing Works]]). If an `argocd-cm` change to ignore rules seems to have no effect, the cached diff may still be in use until the next refresh ([[03 - Diff Customization and ignoreDifferences]]).

### A sync that failed

Read `status.operationState.message` and the per-resource results (`argocd app get guestbook --show-operation`, or the sync result panel in the UI). The phase tells you who stopped it.

| Phase and message | Meaning | Go to |
|---|---|---|
| `Error`, message is a list of conditions | `SyncAppState` refused to start because of a `ComparisonError` or `InvalidSpecError` | The `Unknown` and `InvalidSpecError` playbooks above |
| `Error`, `Sync operation blocked by sync window` | A window closed the operation | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `Failed`, `Shared resource found: ...` | `FailOnSharedResource=true` and another app tracks an object | [[04 - Resource Tracking]] |
| `Error`, `no matching service account found for destination server %s and namespace %s` | Sync impersonation is enabled and no `destinationServiceAccounts` entry matches | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `Failed`, `one or more synchronization tasks are not valid` (with the distinct errors appended after a colon) | A task could not be prepared: unknown kind, missing CRD, an object the project forbids | [[05 - Sync Options]] (`SkipDryRunOnMissingResource`), [[01 - AppProjects]] |
| `Failed`, `one or more objects failed to apply (dry run)` | The dry run rejected an object before anything was applied | The per-resource messages; often a validating webhook or schema error |
| `Failed`, `one or more objects failed to apply, reason: ...` | The real apply was rejected | The text after `reason:` is the API server's message. Immutable fields: [[05 - Sync Options]] (`Replace`, `Force`) |
| `Failed`, `one or more synchronization tasks completed unsuccessfully` | A hook or resource task ended failed (a `PreSync` Job failed, for example) | [[06 - Sync Phases, Waves and Hooks]] |
| `Failed`, `namespace auto creation failed: %s` | `CreateNamespace=true` could not create the namespace | RBAC of the controller or impersonated account |
| `Failed`, `Operation terminated` | Someone ran `argocd app terminate-op` or pressed Terminate | Expected |

An automated sync retries inside its own operation: `autoSync` gives it `Retry: appv1.RetryStrategy{Limit: 5}` unless `spec.syncPolicy.retry` sets something else. Once that operation has ended failed, auto-sync does not start another one for the same revision. The next refresh sets a `SyncError` condition `Failed last sync attempt to <revision>: <message>`, and the controller logs, at warning level, `Skipping auto-sync: failed previous sync attempt to %s and will not retry for %s`. Push a fix or sync manually ([[07 - Automated Sync, Self-Heal and Prune]]).

### A sync stuck in `Running`

`setRunningPhase` in `gitops-engine/pkg/sync/sync_context.go` writes the reason into the operation message while the operation waits. The message is assembled as `waiting for <reason> <group>/<kind>/<name>`, followed by `and N more resources` (or `hooks`) when more tasks are pending. The reason part tells you what it waits for.

| Reason in the message | What is happening | Go to |
|---|---|---|
| `healthy state of` | A resource in a non-final wave is not `Healthy` yet | [[06 - Sync Phases, Waves and Hooks]], then [[09 - Health Assessment and Lua Health Checks]] for why it is not healthy |
| `completion of hook` | A hook (usually a Job) has not finished | Inspect the Job and its pods; [[06 - Sync Phases, Waves and Hooks]] |
| `pruning confirmation of` | An object marked `Prune=confirm` waits for a person | `argocd app confirm-deletion guestbook` ([[05 - Sync Options]]) |
| `deletion of` (or `deletion of hook`) | A pruned object or a replaced hook has not disappeared, often a finalizer | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `one or more tasks are running` | Tasks were applied and the controller is between checks | Wait one requeue, then re-read |

A sync that waits forever can be bounded with `controller.sync.timeout.seconds` ([[05 - The Application Controller]]) or ended with `argocd app terminate-op guestbook`. An `operation` that stays on the Application also makes every new sync fail with `another operation is already in progress` and makes auto-sync log `Skipping auto-sync: another operation is in progress`.

### Auto-sync does nothing

The app is `OutOfSync`, automated sync is configured, and nothing happens. `autoSync` in `controller/appcontroller.go` explains most of its exits in the controller log, at `info` or `warning` level. Search the controller log for the application name and `Skipping auto-sync`:

| Log line | Meaning | Go to |
|---|---|---|
| none at all | `spec.syncPolicy.automated` missing or `enabled: false` (the function returns before logging), or a sync window: `Sync prevented by sync window` is logged by the caller instead | [[07 - Automated Sync, Self-Heal and Prune]], [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `Skipping auto-sync: application status is %s` | Sync status is not `OutOfSync`. With `Unknown`, the real problem is a comparison or spec error | The `Unknown` playbook above |
| `Skipping auto-sync: need to prune extra resources only but automated prune is disabled` | The only differences are objects to delete, and `prune` is off | [[07 - Automated Sync, Self-Heal and Prune]] |
| `Skipping auto-sync: failed previous sync attempt to %s and will not retry for %s` | This revision already failed | Push a new commit or sync manually |
| `Skipping auto-sync: most recent sync already to %s` | This revision was already synced successfully; the drift is in the cluster and `selfHeal` is off | Enable `selfHeal` or sync manually |
| `Skipping auto-sync: already attempted sync to %s with timeout %v (retrying in %v)` | Self-heal is on and waiting out its back-off between attempts | Expected; if it repeats forever, another writer is fighting Argo CD ([[07 - Automated Sync, Self-Heal and Prune]]) |
| `Skipping auto-sync: another operation is in progress` | An operation is still set | The stuck-sync playbook above |
| `SyncError` condition `Skipping sync attempt to %s: auto-sync will wipe out all resources` | Prune on, `allowEmpty` off, and the source rendered nothing that matches | Check `path`, the generator or tracking before touching `allowEmpty` |

When it works, the controller logs `Initiated automated sync to '<revision>'` and records an `OperationStarted` event on the Application.

### Health stuck `Progressing`, `Degraded` or `Missing`

Health is computed per resource and aggregated, so look at the resource tree, not the app ([[09 - Health Assessment and Lua Health Checks]]). `argocd app resources guestbook --output tree=detailed` adds health and reason columns per resource.

| Observation | Usual cause | Go to |
|---|---|---|
| An Ingress or a `LoadBalancer` Service stays `Progressing` | No address in `status.loadBalancer.ingress`; some controllers never set it (`docs/faq.md` names Contour and Traefik) | [[09 - Health Assessment and Lua Health Checks]] |
| A custom resource never turns healthy, or the app is `Healthy` while it is clearly failing | No health check for the kind, or a check that ignores `observedGeneration` | [[09 - Health Assessment and Lua Health Checks]] |
| `Missing` | The object is in Git but not in the cluster: never synced, pruned by someone, or excluded from the cache | [[06 - The Cluster Cache]] |
| App-of-apps parent is `Healthy` while children are broken | No built-in health for `argoproj.io/Application` | [[02 - App of Apps and Cluster Bootstrapping]] |
| `Degraded` with a pod crash loop | A real workload problem | `argocd app logs guestbook --kind Deployment --name guestbook` reads container logs through Argo CD (needs the `logs` RBAC permission) |

### Changes take minutes to appear, or never appear

| Observation | Cause | Go to |
|---|---|---|
| A new commit shows up after 3 to 8 minutes | Normal polling plus the repo server's refs cache, with no webhook | [[12 - Reconciliation Timing and Webhooks]] |
| Webhook delivered (HTTP 200) but nothing refreshes | URL, branch or `manifest-generate-paths` does not match; the API server logs `Received push event` with what it parsed | [[12 - Reconciliation Timing and Webhooks]] |
| Webhook returns 400 with `Webhook processing failed` | Secret mismatch or malformed payload | [[12 - Reconciliation Timing and Webhooks]] |
| A re-published chart, a moved tag or a remote Kustomize base does not show up | Same commit or version, so the manifest cache answers | Hard refresh ([[01 - Refresh, Hard Refresh and Sync]]) |
| A commit elsewhere in a monorepo does not refresh this app | Expected with `manifest-generate-paths` | [[05 - Manifest Generation at Scale]] |

### An application that nothing happens to

`reconciledAt` is old, a refresh annotation never disappears, `argocd app get --refresh` ends with `application refresh deadline exceeded`, and the controller log has nothing about the app. This silence is the clue. `canProcessAppWithDestination` in `controller/appcontroller.go` filters applications before they reach a queue, and its own comment says "nothing logs per Application event" for those it drops. The filters, in the order the code checks them:

1. **Namespace.** The app is outside the control-plane namespace and not in `application.namespaces` ([[05 - Applications in Any Namespace]]).
2. **Skip reconcile.** The app carries `argocd.argoproj.io/skip-reconcile: "true"` (Alpha). This is logged, but only at `debug` (`Skipping Application reconcile based on annotation ...`) ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).
3. **Shard.** The destination cluster is assigned to another controller replica. That replica should process it; if it is down, nobody does ([[04 - Controller Sharding and Dynamic Cluster Distribution]]). `argocd admin cluster stats` prints the inferred shard per cluster.

If none of the filters applies, the controller itself is the suspect: pod health, `argocd_app_reconcile` latency, queue depth and OOM kills ([[05 - The Application Controller]], [[06 - Performance Tuning]]).

### Deletion stuck

| Evidence | Cause | Go to |
|---|---|---|
| Controller log `N objects remaining for deletion`, repeating | A managed object is terminating and blocked by its own finalizer | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| Controller log `Resource ... requires manual confirmation to delete` | `Delete=confirm` or `Prune=confirm` on an object | `argocd app confirm-deletion guestbook` |
| `DeletionError` condition, event `Unable to delete application resources: ...` | Pre- or post-delete hooks failing, project missing, or manifests cannot be generated | [[11 - Orphaned Resources, Finalizers and Application Deletion]]; the FAQ's advice for a deleted repository is `--cascade=false` and manual cleanup |
| Nothing logged at all | The app is filtered (previous playbook), so deletion is never processed | Remove the filter cause |
| `kubectl delete application` returned at once and resources remain | No `resources-finalizer.argocd.argoproj.io` finalizer on the Application | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |

### Access and connectivity errors

| Message or symptom | Cause | Go to |
|---|---|---|
| `permission denied: <resource>, <action>, <object>, sub: <user>, iat: <time>` (assembled by `EnforceErr` in `util/rbac/rbac.go`) | RBAC denies, or the token lacks the group claim you expect. A missing app also returns `permission denied` | `argocd account can-i`, `argocd account get-user-info`, `argocd admin settings rbac can`; [[02 - The RBAC Model and Policy Language]] |
| `permission denied` for an app that may not exist | Existence hiding | `argocd app resources guestbook --project team-asha` reports "not found" instead when you name the project |
| `rpc error: code = Unavailable desc = transport is closing` from the CLI | A proxy or ingress that does not pass HTTP/2 | `--grpc-web` (`docs/faq.md`); [[03 - The API Server]] |
| `x509: certificate signed by unknown authority` (Go's TLS text) from the CLI, or from the repo server for a Git host | Untrusted certificate | Install a trusted certificate; for repositories, `argocd cert add-tls` ([[08 - Private Repositories and Credential Templates]]) |
| `token is revoked, please re-login` | The token's ID is on the revocation list after logout | Log in again ([[03 - Local Users, Accounts and API Tokens]]) |
| `unsatisfied client version constraint` | A very old CLI | Upgrade the CLI ([[08 - CI Integration and the argocd CLI]]) |
| `Invalid content type` (HTTP 415) from a script | A non-GET request without `Content-Type: application/json` | Send the header ([[03 - The API Server]]) |
| SSO loops or fails after the provider accepts the login | `url`, redirect URIs, Dex config, or cookie size | [[04 - SSO in Argo CD]] |
| Everyone logged out at once | `server.secretkey` in `argocd-secret` changed | [[05 - Argo CD Disaster Recovery and Backups]] |

### Every application on one cluster is broken

When many applications fail at once, look for what they share. If they share a destination cluster, the cluster cache is the suspect: the `argocd_cluster_connection_status` metric drops to 0 for that cluster, `ComparisonError` messages mention the cluster, and the controller logs `Failed to sync cluster` with the gitops-engine error `failed to sync cluster <host>: ...`. Causes are network, expired credentials, or an API server that refuses a list the service account cannot perform ([[06 - The Cluster Cache]], [[01 - Cluster Management and Credentials]]). To test the exact credentials Argo CD uses, the troubleshooting guide's recipe is to run `argocd admin cluster kubeconfig <server-url> /tmp/kubeconfig --namespace argocd` inside the controller pod and use `kubectl` with that file (`docs/operator-manual/troubleshooting.md`).

If they share a repository, the repo server or the Git host is the suspect: `argocd_git_lsremote_fail_total` and `argocd_git_fetch_fail_total` rise, and `argocd_repo_pending_request_total` shows a queue ([[04 - The Repo Server]], [[05 - Manifest Generation at Scale]]). If they share nothing but the Argo CD instance, look at the platform: Redis authentication (`NOAUTH` or `WRONGPASS` in every component, [[07 - Redis and the Caching Layers]]), a settings change that triggered a full cluster re-list ([[09 - Configuration Surfaces]]), an upgrade that emptied the caches ([[02 - Upgrades and Breaking Changes]]), or resource exhaustion ([[06 - Performance Tuning]], [[06 - Argo CD High Availability]]).

## Example

Asha reports that `guestbook` on `staging` stopped updating after she restructured the repository. Ravi runs the first-five-minutes routine. `argocd app get guestbook -o yaml` shows this status (abridged to the four fields):

```yaml
# not-validated: status excerpt only, written by the controller
status:
  reconciledAt: "2026-11-30T16:41:07Z"
  sync:
    status: Unknown
    revision: 9f3c1d27a4b8e65f0c2d9a1e7b3f5c8d2e4a6b10
  health:
    status: Healthy
  conditions:
    - type: ComparisonError
      message: "Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = Manifest generation error (cached): apps/guestbook: app path does not exist"
      lastTransitionTime: "2026-11-30T16:22:51Z"
  operationState:
    phase: Succeeded
    message: successfully synced (all tasks run)
```

Ravi reads it top to bottom:

1. **`reconciledAt` is a minute old and there is no refresh annotation.** The controller is processing the app, so the silent-app filters are ruled out.
2. **`ComparisonError` with `Failed to load target state`.** The repo server could not render. Health still reads `Healthy` because the live objects did not change; the last *operation* `Succeeded` long ago. Neither says anything about the current problem.
3. **Layer 4 says `Manifest generation error (cached): apps/guestbook: app path does not exist`.** Two facts: the path is wrong at this revision, and the repo server has stopped retrying, so a fix in Git alone will not show up until a hard refresh or until the pause expires ([[04 - The Repo Server]]).
4. **Reproduce.** `argocd app manifests guestbook` returns the same path error. Asha's restructuring moved the directory to `apps/guestbook/base`.
5. **Fix.** The Application's `path` changes in Git (in the repository that manages Applications, since this team manages Argo CD declaratively):

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  project: team-asha
  source:
    repoURL: https://git.example.com/team-asha/guestbook.git
    targetRevision: main
    path: apps/guestbook/base
  destination:
    name: staging
    namespace: guestbook
  syncPolicy:
    automated:
      enabled: true
      prune: true
      selfHeal: true
```

6. **Clear the cached error.** `argocd app get guestbook --hard-refresh`. The controller log shows `Refreshing app status (hard refresh requested), level (3)`; the repo server renders and logs `setting manifests cache`; the condition disappears and sync status becomes `OutOfSync` (the new path renders slightly different objects). Auto-sync logs `Initiated automated sync to '<sha>'`, and the Application's events show `OperationStarted` and then `OperationCompleted`.

Had Ravi skipped step 3 and clicked Sync, the operation would have ended in phase `Error` with the comparison error as its message, because `SyncAppState` refuses to run while a `ComparisonError` exists.

> [!info] Built from
> `controller/state.go` (`CompareAppState`, `GetRepoObjs`), `reposerver/repository/repository.go` (`cachedManifestGenerationPrefix`, `runManifestGenAsync`), `util/app/path/path.go` (`ErrMessageAppPathDoesNotExist`), `controller/sync.go` (`SyncAppState`), `controller/appcontroller.go` (`needRefreshAppStatus` log line, `autoSync`) and `docs/user-guide/commands/argocd_app_manifests.md` at v3.6.3. The condition message is assembled from the format strings in those files, not captured from a cluster; the SHA and times are illustrative. The Application was validated against the v3.6.3 CRD.

## Under the hood

Every signal the playbooks use is produced at a known point in the controller's work. All paths are in `argo-cd` at v3.6.3. In the order the code runs for one application:

1. **The filter gate.** Informer events go through `canProcessApp`, which calls `canProcessAppWithDestination` in `controller/appcontroller.go`. It returns false for an app outside the watched namespaces (`isAppNamespaceAllowed`), for a true `argocd.argoproj.io/skip-reconcile` annotation (debug log only), and for an app whose destination belongs to another shard (`clusterSharding.IsManagedClusterByServer` or `IsManagedCluster`). The comment states that callers on the informer path drop the error, "which is why nothing logs per Application event". This is the source of every silent app.
2. **Refresh decision.** `processAppRefreshQueueItem` calls `needRefreshAppStatus`, which logs `Refreshing app status (<reason>), level (<n>)` when it decides to compare ([[01 - Refresh, Hard Refresh and Sync]]).
3. **Spec and project check.** `refreshAppConditions` calls `getAppProj` (missing project becomes `Application referencing project %s which does not exist` in `projectErrorToCondition`, a forbidden namespace becomes `ErrProjectNotPermitted`) and then `argo.ValidatePermissions` in `util/argo/argo.go`, which returns the `InvalidSpecError` messages. If any error condition results, the caller sets sync and health to `Unknown`, persists, writes an empty resource tree and returns.
4. **Comparison.** `CompareAppState` in `controller/state.go` appends a `ComparisonError` for each failed step, with the prefixes listed in the `Unknown` playbook, and sets `syncCode = SyncStatusCodeUnknown` when objects could not be loaded. Repository errors on non-level-3 comparisons are swallowed within the grace period (debug log `Ignoring repo error %v, already encountered error in grace period`) and return `ErrCompareStateRepo`, which leaves the previous status in place. Warnings (`SharedResourceWarning`, `ExcludedResourceWarning`) are added in the same function. Health errors become `error setting app health: ...`.
5. **Persist.** `persistReconciliationStatus` calls `persistAppStatus`, which patches the status and records Kubernetes events with reason `ResourceUpdated` and the messages `Updated sync status: %s -> %s` and `Updated health status: %s -> %s`. If nothing changed it logs `No status changes. Skipping patch`. If the patch is too large for the API server, it logs `Application status exceeds the Kubernetes resource size limit; falling back to error condition only` and writes only an `UnknownError` condition saying so.
6. **Auto-sync.** `autoSync` logs each `Skipping auto-sync: ...` reason, returns a `SyncError` condition for a failed previous attempt or an empty render with prune, and on success logs and records `Initiated automated sync to '%s'`. The caller logs `Sync prevented by sync window` when a window blocks it.
7. **Operation.** On the operation queue, `SyncAppState` in `controller/sync.go` sets phase `Error` without starting if error conditions exist, if a window blocks it (`Sync operation blocked by sync window`), or if impersonation finds no account. Otherwise it hands over to gitops-engine's sync context, where `setRunningPhase` writes the `waiting for ...` messages and `executeSyncFailPhase` writes the `..., reason: ...` failure messages.
8. **Deletion.** For an app with a deletion timestamp and no operation, `finalizeApplicationDeletion` runs; on error the caller sets a `DeletionError` condition with the error text and records the warning event `Unable to delete application resources: %v`. Progress is logged as `%d objects remaining for deletion`.

The API server adds its own layer for interactive requests: RBAC errors from `EnforceErr` in `util/rbac/rbac.go`, sync refusals such as `cannot sync: blocked by sync window` and `Cannot sync to %s: auto-sync currently set to %s` in `server/application/application.go`, and `another operation is already in progress` from `SetAppOperation` in `util/argo/argo.go`.

## Failure modes

These are the mistakes people make while troubleshooting, not the faults themselves.

| Symptom | Cause | Fix |
|---|---|---|
| Hours spent on sync options while the app shows `Unknown` | Sync is refused while a `ComparisonError` or `InvalidSpecError` exists | Fix the condition first; read the four fields before acting |
| The fix is in Git but the error stays | The repo server serves `Manifest generation error (cached)` | Hard refresh after fixing |
| Searching the controller log for an app finds nothing | The app is filtered (namespace, skip-reconcile, shard), or you are reading the wrong controller replica | Check the filters in order; with sharding, find the replica that owns the cluster |
| Raising `controller.log.level` to debug changes nothing | The key reaches the container as an environment variable | Restart the controller StatefulSet |
| Treating `operationState.phase: Succeeded` as "the app is fine" | It describes the last operation, which may be old | Read sync status, health and conditions too |
| Treating `Healthy` as "the deploy worked" | Health of the live objects, which may still be the previous version when the render fails | Check sync status and the synced revision |
| Clicking Refresh during a Git outage and seeing `Unknown` | User refresh skips the repo error grace period | Expected; wait for the repository |
| Hard refreshing everything to "be safe" | Each hard refresh is a full render and pull | Hard refresh only the affected app |
| Kubernetes events for the Application are gone | Events expire (the kube-apiserver default `--event-ttl` is one hour) | Use controller logs and notifications for history; capture events early |
| `argocd app diff` shows nothing while the UI shows `OutOfSync` | The CLI and controller diff with different settings | Trust the controller; see [[02 - How Diffing Works]] |
| Editing a generated Application to test a fix, and the change vanishes | The ApplicationSet controller owns it | Change the ApplicationSet, or use its ignore rules ([[06 - Controlling Resource Modification and Deletion]]) |

## Debugging

A compact kit. Every command and flag is in `docs/user-guide/commands/` at v3.6.3.

- **Status:** `argocd app get guestbook` (add `--show-operation` for the operation, `-o yaml` for everything, `--refresh` or `--hard-refresh` to force a comparison first). `kubectl get application guestbook -n argocd -o yaml` works without the API server, which helps when the API server is the problem.
- **Timeline:** `kubectl get events -n argocd --field-selector involvedObject.name=guestbook` shows `Updated sync status: ...`, `Updated health status: ...`, `OperationStarted`, `OperationCompleted` and deletion warnings, while they last.
- **Rendering:** `argocd app manifests guestbook` (Git, default) and `--source live`; `--revision` to test a commit; `--local` to test a working copy.
- **Diff:** `argocd app diff guestbook`, with `--server-side-diff` when the app uses server-side diff ([[02 - How Diffing Works]]).
- **Resources and health:** `argocd app resources guestbook --output tree=detailed`, `--orphaned` for orphans; `argocd app logs` for container logs.
- **Operations:** `argocd app terminate-op guestbook`, `argocd app confirm-deletion guestbook`.
- **Settings offline:** `argocd admin settings validate`, `argocd admin settings resource-overrides ignore-differences`, `... health`, `... list-actions` and `... run-action` against local files (`docs/operator-manual/troubleshooting.md`); `argocd admin settings rbac validate` and `argocd admin settings rbac can` for policy ([[02 - The RBAC Model and Policy Language]]).
- **Access:** `argocd account can-i sync applications team-asha/guestbook`, `argocd account get-user-info`.
- **Clusters and shards:** `argocd admin cluster stats` (statistics and inferred shard), `argocd admin cluster shards` (per-shard share of resources), `argocd admin cluster kubeconfig` (the credentials Argo CD uses).
- **Whole-instance comparison:** `argocd admin app get-reconcile-results PATH` reconciles all applications and writes a summary file ("Reconcile all applications and stores reconciliation summary in the specified file"); `argocd admin app diff-reconcile-results` compares two such files. Useful before and after an upgrade ([[02 - Upgrades and Breaking Changes]]).
- **Logs to grep in the controller:** `Refreshing app status`, `Reconciliation completed` (with `time_ms` and per-step checkpoints), `Skipping auto-sync`, `Sync prevented by sync window`, `objects remaining for deletion`, `Failed to sync cluster`.
- **Metrics:** `argocd_app_info` (sync and health per app), `argocd_app_condition` (only for condition types listed in `controller.metrics.application.conditions`, empty by default), `argocd_app_reconcile`, `argocd_app_sync_total`, `argocd_cluster_connection_status`, `argocd_git_lsremote_fail_total`, `argocd_git_fetch_fail_total`, `argocd_repo_pending_request_total`. Alerts built on them are in [[03 - Argo CD Metrics and Alerting]].

## When to use each tool

| Situation | Reach for | Why |
|---|---|---|
| Any report of "it's broken" | The four status fields | They name the component in seconds |
| `ComparisonError` from rendering | `argocd app manifests`, then repo server logs | Reproduces the render without the controller |
| `OutOfSync` that never clears | `argocd app diff` or the UI diff | The field tells you the cause |
| Sync failed or stuck | `status.operationState.message` and per-resource results | gitops-engine writes the exact reason |
| Auto-sync idle | Controller log, `Skipping auto-sync` | `autoSync` logs nearly every exit |
| App silent | The three filters, then controller health | Filtered apps produce no logs |
| Many apps at once | What they share: cluster, repository or instance | Points at the cluster cache, the repo server or the platform |
| Testing a settings change before applying | `argocd admin settings ...` against local files | No risk to production |
| Before and after an upgrade | `argocd admin app get-reconcile-results` and `diff-reconcile-results` | Shows status changes across the whole instance |
| Permission questions | `argocd account can-i`, `argocd admin settings rbac can` | Answers from the real policy |

## Sources

- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationConditionType` constants, `IsError`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `canProcessApp`, `canProcessAppWithDestination`, `processAppRefreshQueueItem`, `needRefreshAppStatus`, `refreshAppConditions`, `projectErrorToCondition`, `getAppProj`, `persistReconciliationStatus`, `persistAppStatus`, `autoSync`, `processAppOperationQueueItem`, `finalizeApplicationDeletion`
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`, `GetRepoObjs`, `ErrCompareStateRepo`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`
- `argo-cd` `gitops-engine/pkg/sync/sync_context.go` at v3.6.3: `setRunningPhase`, `executeSyncFailPhase`, operation phase messages
- `argo-cd` `gitops-engine/pkg/sync/common/types.go` and `gitops-engine/pkg/health/health.go` at v3.6.3: `OperationPhase`, `HealthStatusCode`
- `argo-cd` `gitops-engine/pkg/cache/cluster.go` at v3.6.3: cluster sync errors
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `cachedManifestGenerationPrefix`, `runManifestGenAsync`, `toUserInputStatusError`
- `argo-cd` `util/app/path/path.go` at v3.6.3: `ErrMessageAppPathDoesNotExist`
- `argo-cd` `util/argo/argo.go` at v3.6.3: `ValidatePermissions`, `ErrProjectNotPermitted`, `SetAppOperation`
- `argo-cd` `util/argo/audit_logger.go` at v3.6.3: event reasons
- `argo-cd` `util/rbac/rbac.go` at v3.6.3: `EnforceErr`
- `argo-cd` `server/application/application.go` at v3.6.3: `Get`, `Sync`
- `argo-cd` `manifests/install.yaml` at v3.6.3: workload names
- `argo-cd` `docs/operator-manual/troubleshooting.md` at v3.6.3
- `argo-cd` `docs/faq.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3: log level keys
- `argo-cd` `docs/operator-manual/metrics.md` at v3.6.3: `argocd_app_condition` configuration
- `argo-cd` `docs/user-guide/commands/` at v3.6.3: `argocd_app_get.md`, `argocd_app_manifests.md`, `argocd_app_resources.md`, `argocd_app_logs.md`, `argocd_admin_app_get-reconcile-results.md`, `argocd_admin_cluster_stats.md`, `argocd_admin_cluster_shards.md`, `argocd_admin_settings_validate.md`
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (Skip Application Reconcile: Alpha)
- Kubernetes `kube-apiserver` command reference, `--event-ttl` (default 1h0m0s): https://kubernetes.io/docs/reference/command-line-tools-reference/kube-apiserver/

## Key takeaways

- Start every investigation with four fields: sync status, health, conditions and operation state. Together they name the component.
- Error messages are layered. The controller prefix says which step failed, the source number says which source, the gRPC code says how the call failed, and the last layer is the real cause.
- `InvalidSpecError` and `ComparisonError` block every sync. Fix them first.
- `Manifest generation error (cached)` means the repo server stopped trying. Fix the cause, then hard refresh.
- gitops-engine writes exactly what a running sync waits for (`waiting for healthy state of ...`, `completion of hook`, `pruning confirmation of`, `deletion of`) and why a failed one failed (`reason: ...`).
- `autoSync` logs almost every reason it does nothing. Search for `Skipping auto-sync`.
- Silence is a clue. Apps outside the watched namespaces, with skip-reconcile, or on another shard produce no logs.
- When many apps break at once, find what they share: a cluster, a repository or the instance.

## Common misconceptions

- **"Sync again and it will fix itself."** A sync is refused outright while a comparison or spec error exists, and it reuses cached manifests even when it runs.
- **"`Healthy` means my change is live."** Health describes whatever is running. When rendering fails, the old version can be perfectly healthy.
- **"No log lines means the controller is fine."** Filtered applications are never logged. No log lines often means the app never reached the controller.
- **"`permission denied` means my RBAC is wrong."** It may also mean the app does not exist. Argo CD hides existence on purpose.
- **"The error at the start of the message is the cause."** The start is where the error ended up. The cause is at the end.
- **"Debug logging can be switched on live."** The log level reaches the containers as an environment variable; it takes a restart.

## Self-check questions

1. An app shows sync `Unknown`, health `Unknown` and an empty resource tree. Which function stopped the refresh, and what kind of condition do you expect?
2. Split this message into its layers and name the code that wrote each: `Failed to load target state: failed to generate manifest for source 2 of 2: rpc error: code = Unknown desc = Manifest generation error (cached): ...`.
3. Why does clicking Sync on an app with a `ComparisonError` not help, and what phase does the operation end in?
4. A sync has been `Running` for 20 minutes with `waiting for completion of hook batch/Job/db-migrate`. What do you inspect, and what are your two ways out?
5. An automated app is `OutOfSync` and the controller log shows `Skipping auto-sync: most recent sync already to 4e1a...`. What happened, and what is the fix?
6. Asha's app in namespace `team-asha` never updates and there is nothing about it in any controller log. List the three filters in the order the code checks them.
7. Thirty applications on `prod` turn `Unknown` at the same time while apps on `staging` are fine. Where do you look first, and which metric confirms it?

> [!success]- Answers
> 1. `refreshAppConditions` in `controller/appcontroller.go`. The project or the spec's permissions failed, so the condition is `InvalidSpecError` (or `UnknownError` if the check itself errored). The caller sets both statuses to `Unknown`, writes an empty tree and returns before any manifests are generated.
> 2. `Failed to load target state: ` from `CompareAppState` (desired state could not be loaded); `failed to generate manifest for source 2 of 2: ` from `GetRepoObjs` (the second source failed); `rpc error: code = Unknown desc = ` from gRPC (the repo server returned an error); `Manifest generation error (cached): ...` from the repo server, which has paused generation and returns the stored error. Fix the cause, then hard refresh.
> 3. `SyncAppState` checks for `ComparisonError` and `InvalidSpecError` conditions before doing anything and sets phase `Error` with the conditions as the message. The fix is to resolve the comparison error.
> 4. The Job `db-migrate` and its pods: scheduling, image pulls, container logs, `activeDeadlineSeconds`. Ways out: fix the Job so it completes, or `argocd app terminate-op` (and in future bound syncs with `controller.sync.timeout.seconds`).
> 5. That revision was already synced successfully; the app is out of sync because the cluster drifted, and `selfHeal` is off. Enable `selfHeal`, or sync manually.
> 6. Namespace (`application.namespaces` does not include `team-asha`, `isAppNamespaceAllowed`), the `argocd.argoproj.io/skip-reconcile` annotation (debug log only), and the shard (the `prod` or `staging` destination belongs to another controller replica, which may be down).
> 7. The cluster cache for `prod`: the `argocd_cluster_connection_status` metric for that cluster drops to 0, `ComparisonError` messages mention the cluster, and the controller logs `Failed to sync cluster`. Then test the credentials with `argocd admin cluster kubeconfig` from the controller pod.

## Exercises

1. Read `CompareAppState` in `controller/state.go` at v3.6.3 and list every place it appends a `ComparisonError` or `UnknownError`. For each, write one realistic cause and the chapter of this book that explains it.
2. Read `autoSync` in `controller/appcontroller.go`. Find the exits that return without logging anything at `info` level, and design an alert (metric or log query) that would still catch an app stuck in each.
3. Read `setRunningPhase` and `executeSyncFailPhase` in `gitops-engine/pkg/sync/sync_context.go`. Write the exact operation message for: two hooks still running, the first named `PreSync` Job `migrate` in group `batch`; and one resource pending deletion.
4. Build a one-page runbook for your team from this chapter: the four fields, the flowchart, and the five log searches you would run first. Decide which of them a developer without cluster access can do through the Argo CD UI and CLI alone.
5. If you have a test cluster: create an Application whose `path` does not exist, watch the condition change from the plain error to `Manifest generation error (cached)` after repeated refreshes, then fix the path and observe that only a hard refresh clears it.

## What changed in your mental model?

Before: troubleshooting Argo CD means reading logs until something looks wrong. After: the Application's status already holds a structured diagnosis. Four fields tell you which stage failed (filter, spec check, comparison, auto-sync, operation, deletion), each stage writes its own recognisable messages, and the error text is layered in the same order the request travelled. Logs confirm a hypothesis the status gave you. And when the status says nothing at all, that silence points at the filters in front of the controller.

## Can you explain this to a teammate?

A developer on your team says "Argo CD is flaky, half the time I sync and nothing happens". In two minutes, walk them through the four fields on their app, show them which one would have told them their sync was refused, and give them the one log search (`Skipping auto-sync`) and the one command (`argocd app manifests`) that answer most of their questions without asking the platform team.

## Red-team this design

> Ravi's team decides that troubleshooting takes too long. They write a runbook: "If an application is not `Synced` and `Healthy`, run `argocd app sync --force --replace --prune` on it. If that fails, delete the Application with `kubectl delete application` and let the app-of-apps recreate it. If the controller logs nothing about an app, restart the controller." A CronJob applies the first step automatically every ten minutes to every app.

What can go wrong?

> [!success]- Discussion
> - **Blind syncs do not fix most causes.** `Unknown` apps with a comparison or spec error are refused by `SyncAppState`; the CronJob just produces `Error` operations. `OutOfSync` caused by a webhook-mutated field comes straight back.
> - **`--force` and `--replace` are destructive.** Replace and force delete and recreate objects instead of patching: Services can get new cluster IPs, pods restart, and immutable-field conflicts are "solved" by deleting the object ([[05 - Sync Options]]). Doing this every ten minutes to every app is an outage generator.
> - **`--prune` on a broken render deletes things.** If a render bug drops objects, a forced prune removes them from the cluster. Auto-sync has a guard (`auto-sync will wipe out all resources`) precisely for the empty-render case; a manual sync does not.
> - **The CLI sync replaces the spec's sync options.** `--replace` sends its own option list, so options such as `CreateNamespace=true` in the spec are dropped for that operation ([[01 - Refresh, Hard Refresh and Sync]]).
> - **`kubectl delete application` without the finalizer orphans everything, or with it deletes everything.** Either outcome is worse than the original problem ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).
> - **Restarting the controller does not help a filtered app.** An app outside `application.namespaces`, with skip-reconcile, or on another shard stays silent after a restart, and a restart of a large controller re-lists every cluster.
> - **The CronJob holds a powerful token.** Sync with override on every app is a high-value credential.
> - **Better:** read the four fields first; alert on conditions and operation phases; route `ComparisonError` to the app owner with layer 4 of the message; keep forced options as rare, manual, per-resource decisions.

## Common interview and system-design question

*"An Argo CD application shows `Unknown`. Walk me through how you would troubleshoot it."* A strong answer starts with the status, not the logs: sync status, health, conditions and operation state. It separates `InvalidSpecError` (project and permissions, health also `Unknown`, empty tree) from `ComparisonError`, reads the comparison error's prefix to locate the failing step (target state from the repo server, live state from the cluster cache, diff or health), and reads the last layer of the message as the real cause. It mentions reproducing the render with `argocd app manifests`, the repo server's cached-error pause and the hard refresh that clears it, the repository error grace period that hides short outages from timer refreshes, and that syncs are refused until the error is gone. Strong candidates add the silent-app case (namespace, skip-reconcile and shard filters that log nothing) and how they would tell a single-app problem from a cluster-wide or repository-wide one.

## What to build next

Read [[08 - CI Integration and the argocd CLI]] to see how a pipeline uses the same status fields and commands to decide whether a deploy succeeded, then [[03 - Argo CD Metrics and Alerting]] to turn the signals in this chapter into alerts that fire before Asha messages you.

**Next:** [[08 - CI Integration and the argocd CLI]]
