#argocd #workflows #multi-tenancy #scaling #troubleshooting

# Synchronization, parallelism and workflow restrictions

> [!abstract] What you will learn
> - The four layers that limit concurrency in Argo Workflows: controller-wide and per-namespace workflow parallelism, workflow and template `parallelism`, mutexes and semaphores, and the pod creation rate limit.
> - How mutexes and semaphores work at workflow level and template level: lock names, namespaces, ConfigMap-sized semaphores, database locks shared across controllers, and the priority queue in front of every lock.
> - What happens to locks across retries, controller restarts, deleted workflows and shutdowns, and why a lock can be "poisoned".
> - How `priority` orders both the parallelism queue and lock queues.
> - Workflow restrictions (`templateReferencing: Strict` and `Secure`): what they enforce, the allow-list of fields a submitter may still set, and the advisories that shaped it.
> - The code path at v4.1.7, from the throttler in `processNextItem` to `TryAcquire` in `workflow/sync`, and how to debug a workflow that is waiting.

## The problem

Ravi runs one Argo Workflows controller for three teams. Last week Asha's team submitted 400 nightly workflows at once and starved everyone else; two release workflows for the same service ran at the same time and raced each other's `kubectl apply`; a data job opened 300 connections to a test database that allows 20; and a contractor submitted a hand-written Workflow that mounted a host path, although the platform team had published a hardened WorkflowTemplate for exactly that job.

Each problem is a different kind of limit:

| Problem | Limit needed | Feature |
|---|---|---|
| Too many workflows running cluster-wide or in one namespace | Count of running workflows | `parallelism`, `namespaceParallelism`, the `parallelism-limit` namespace label |
| Too many pods inside one workflow | Count of active pods or children | `spec.parallelism`, template `parallelism` |
| Two runs must not overlap | Exclusive access to a named thing | Mutex |
| At most N users of a shared resource | Counted access | Semaphore |
| Pods created too fast for the API server | Rate | `resourceRateLimit` |
| Users must only run approved definitions | Admission rule for Workflows | `workflowRestrictions` |

This chapter covers all of them. The controller's reconcile loop, where these checks run, is in [[01 - Workflow Concepts and Architecture]]; WorkflowTemplates, which the restrictions depend on, are in [[06 - WorkflowTemplates and CronWorkflows]].

## Four layers of concurrency control

```mermaid
flowchart TD
    W["Workflow created"] --> T{"Throttler: parallelism and namespaceParallelism"}
    T -->|"over limit"| P1["Phase Pending: postponed, queued by priority"]
    T -->|"admitted"| L{"Workflow-level mutexes and semaphores"}
    L -->|"not acquired"| P2["Phase Pending: Waiting for lock"]
    L -->|"acquired"| E["executeTemplate for each node"]
    E --> PA{"spec.parallelism and template parallelism"}
    PA -->|"reached"| WAIT["Node not started this reconcile"]
    PA -->|"ok"| TL{"Template-level mutexes and semaphores"}
    TL -->|"not acquired"| P3["Node Pending: synchronizationStatus.waiting"]
    TL -->|"acquired"| RL{"resourceRateLimit"}
    RL --> POD["Pod created"]
```

The checks run in this order on every reconcile. A workflow that is admitted and holds its workflow-level lock still counts against controller parallelism while its nodes wait for template-level locks, and a node that waits for a template lock still counts toward nothing else. The parallelism page warns about the first effect: "Workflows that are executing but restricted from running more nodes due to other mechanisms will still count toward parallelism limits."

## Controller-level parallelism

Two keys in the workflow controller ConfigMap limit how many workflows run at once (`Parallelism` and `NamespaceParallelism` in `config/config.go`):

```yaml
# not-validated: fragment of the workflow-controller-configmap data section
parallelism: "50"
namespaceParallelism: "20"
```

Either one at `0` (or unset) means no limit (`NewMultiThrottler`: "a parallelism value of zero disables throttling"). A namespace can override the default with the label `workflows.argoproj.io/parallelism-limit: "<n>"`, which "override[s] global namespace limits", provided the controller can `get`, `watch` and `list` namespaces (the namespace watcher in `workflow/controller/ns_watcher.go`; the shipped cluster role grants this). Changes to `parallelism` and, since v4.1, to `namespaceParallelism` are applied by hot reload without a restart (`docs/new-features.md`).

The throttler (`multiThrottler` in `workflow/sync/multi_throttler.go`) keeps a set of running workflows and one priority queue of pending workflows per namespace. When capacity frees up, it compares the heads of all namespace queues that are below their namespace limit and admits the best one. "Best" is `queueLess`: higher `spec.priority` first, then earlier `creationTimestamp`, then the workflow key in byte order as a tie-break. That is why the parallelism page notes that "it is plausible for a workflow with a lower priority to be run first if a namespace is at its namespace parallelism limits".

A throttled workflow that has not started gets phase `Pending` and the message "Workflow processing has been postponed because too many workflows are already running" ([[01 - Workflow Concepts and Architecture]]). Two kinds of workflow skip the throttle in `processNextItem`: one already in phase `Running` (for example after a controller restart, when `Init` re-registers all running workflows) and one being terminated.

### Priority

`spec.priority` is an integer, default 0. The parallelism page: "workflows with higher priority numbers will start before lower priority ones." The same number orders every lock queue (below). It does not pre-empt anything: a running low-priority workflow keeps its slot.

## Parallelism inside a workflow

| Field | Limits | Checked in |
|---|---|---|
| `spec.parallelism` | Active pods of the whole workflow | `checkParallelism`: "workflow active pod spec parallelism reached" |
| `parallelism` on a steps or DAG template | Active children of that template invocation, including nested ones (`parallelism-nested-workflow.yaml` "shows how parallelism is inherited by children") | `checkParallelism`: "template active children parallelism exceeded" |

When either limit is reached, `executeTemplate` returns `ErrParallelismReached` ("Max parallelism reached") for that node and tries again on a later reconcile. `operate` treats it as "a normal, transient backpressure condition, not an error". These limits only apply inside one workflow; the synchronization page says so explicitly ("this only restricts concurrent executions within the same Workflow").

### Pod creation rate

`resourceRateLimit` in the controller ConfigMap limits how fast the controller creates pods across all workflows. The sample ConfigMap describes it as "intended to mitigate flooding of the Kubernetes API server by workflows with a large amount of parallel nodes":

```yaml
# not-validated: fragment of the workflow-controller-configmap data section
resourceRateLimit: |
  limit: 10
  burst: 25
```

Unset, `GetResourceRateLimit` returns an effectively unlimited rate. A throttled pod creation surfaces as "resource creation rate-limit reached" and is retried. Tuning it together with the controller's `--qps` and `--burst` is covered in [[11 - Scaling and Operating Argo Workflows]].

## Mutexes and semaphores

The synchronization page: "You can use mutexes to restrict Workflows or Templates to only having a single concurrent execution" and "semaphores to restrict Workflows or Templates to a configured number of parallel executions". Both are configured under `synchronization`, either on the Workflow spec (the whole workflow holds the lock from start to finish) or on a template (each execution of the template holds it while it runs).

```yaml
# not-validated: fragment showing both forms
synchronization:
  mutexes:
    - name: release-guestbook
  semaphores:
    - configMapKeyRef:
        name: shared-limits
        key: integration-db
```

`mutexes` and `semaphores` are lists (v3.6 and later). The singular `mutex` and `semaphore` fields were removed in v4.0 (`docs/upgrading.md`); `argo convert` rewrites old manifests. With several locks, the workflow or template waits until it can take all of them.

### Lock kinds

| Kind | Configured as | Size comes from | Shared across |
|---|---|---|---|
| Local mutex | `mutexes: [{name: x}]` | Always 1 | Workflows on this controller |
| Local semaphore | `semaphores: [{configMapKeyRef: {name, key}}]` | The integer at `data.<key>` of that ConfigMap | Workflows on this controller |
| Database mutex | `mutexes: [{name: x, database: true}]` | Always 1 | All controllers sharing the sync database |
| Database semaphore | `semaphores: [{database: {key: x}}]` | A row in the `sync_limit` table, name `<namespace>/<key>` | All controllers sharing the sync database |

Local locks live in the controller's memory: "Local locks are local to the controller that is running them, and only affect Workflows that are running on that controller." Database locks need a PostgreSQL, MySQL or MariaDB database configured in the `synchronization` section of the controller ConfigMap; without it, using one fails with "synchronization database session is not available".

### Lock names and namespaces

Every lock is identified by a namespace and a name. `getMutexLockName` and `getSemaphoreLockName` in `workflow/sync/lock_name.go` use the lock's `namespace` field if set and the Workflow's namespace otherwise, and `lockName.String` encodes them as:

| Kind | Encoded name | Example |
|---|---|---|
| Local mutex | `<namespace>/Mutex/<name>` | `pipelines/Mutex/release-guestbook` |
| Local semaphore | `<namespace>/ConfigMap/<configmap>/<key>` | `pipelines/ConfigMap/shared-limits/integration-db` |
| Database lock | `<namespace>/Database/<name>` | `pipelines/Database/prod-deploys` |

These strings appear in workflow status, messages and logs. In the database, the state and lock tables use `sem/<namespace>/<key>` and `mtx/<namespace>/<key>`, and the limit table uses `<namespace>/<key>` (synchronization page, "Understanding Database Lock Keys").

The `namespace` field lets workflows in different namespaces share a lock: "If you refer to a common ConfigMap by setting the `namespace` field you can share locks between namespaces." The other side of that sentence matters for multi-tenancy: nothing stops a Workflow in one namespace from naming a lock in another namespace. A tenant who can submit Workflows can queue on, hold, or keep busy any local mutex or semaphore in the cluster whose name they know, and for a semaphore the controller reads the size from the ConfigMap in the named namespace using its own permissions. Locks coordinate cooperating workflows; they are not an isolation boundary between tenants.

### Semaphore sizes

For a ConfigMap semaphore, `getSyncLimit` in `workflow/controller/controller.go` reads the ConfigMap in the lock's namespace with the controller's own client and parses the value with `strconv.Atoi`. A missing key fails with "Sync configuration key '<key>' not found in ConfigMap". By default the limit is re-read every time it is checked (`semaphoreLimitCacheSeconds`, "Defaults to 0 seconds (re-fetch every time the semaphore is checked)"), and a metadata-only informer on ConfigMaps requeues waiting workflows when a ConfigMap changes (`newSemaphoreConfigMapInformer`, disabled with `WATCH_CONTROLLER_SEMAPHORE_CONFIGMAPS=false`).

A limit of `0` is allowed and means closed: `checkAcquire` returns "Failed to get semaphore limit for <name>" and nobody acquires it. The source comments call this "an 'approval gate' held closed until raised". Lowering a limit below the current holder count does not evict holders; `resize` keeps them and new acquisitions wait until the count drains below the new limit.

### The queue in front of every lock

Waiting is ordered, not first-come-first-served by reconcile. "When a Workflow cannot acquire a lock it will be placed into a ordered queue" (synchronization page), ordered by priority, then creation time, then key (the same `queueLess` as the throttler). "Workflows can only acquire a lock if they are at the front of the queue for that lock." `prioritySemaphore.checkAcquire` in `workflow/sync/semaphore.go` enforces it: a holder that is not at the front gets "Waiting for <lock> lock. Lock status: <available>/<limit>", even if a slot is free, and the front waiter is requeued instead. When a lock is released, `notifyWaiters` requeues the next waiters after `SEMAPHORE_NOTIFY_DELAY` (default 1 s).

> [!warning] Multiple locks and head-of-line blocking
> The synchronization page warns: "If a Workflow is at the front of the queue and it needs to acquire multiple locks, all other Workflows that also need those same locks will wait. This applies even if the other Workflows only wish to acquire a subset of those locks." Keep lock sets small and consistent across workflows.

### Who holds a lock, and for how long

The holder key is `<namespace>/<workflow>` for a workflow-level lock and `<namespace>/<workflow>/<nodeID>` for a template-level lock (`getHolderKey`).

- **Workflow level.** Acquired at the top of `operate`, before any node runs. While waiting, the workflow's phase stays `Pending` with the lock's waiting message. It is released when the workflow is fulfilled (`ReleaseAll` in `persistUpdates`).
- **Template level.** Acquired in `executeTemplate` after the parallelism checks. While waiting, the node is `Pending`, its message is the waiting message, and `status.nodes[id].synchronizationStatus.waiting` names the lock. It is released when the node is fulfilled.
- **Retried templates.** The lock is taken for the node name of the Retry node, before the retry logic runs, so one Retry node holds the lock across all its attempts and back-off waits ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]). A template that errors and is not going to be retried (no `retryStrategy`, or a policy that does not retry errors) releases immediately.
- **Steps and DAG templates.** A lock on a steps or DAG template is held until the whole sub-graph has finished.
- **Shutdown.** Pending nodes that wait for a lock are failed with "Stopped with strategy '...'" when the workflow is stopped or terminated, because their pod will never be created.
- **Deleted workflows.** Every minute `CheckWorkflowExistence` releases holds and queue entries of workflows that no longer exist in the informer (`workflowExistenceCheckPeriod`).

> [!danger] Do not take the same lock at workflow and template level
> The workflow-level holder `<ns>/<wf>` and a template-level holder `<ns>/<wf>/<node>` are different keys. If a workflow holds mutex `x` at workflow level and one of its templates also asks for `x`, the template waits for a holder that only releases when the workflow finishes. From the code, nothing detects this; the workflow hangs until it hits a deadline.

### Restarts and poisoned locks

Local locks are in memory, so a restarted (or newly elected) controller rebuilds them. `initManagers` lists every `Running` workflow and `Manager.Initialize` re-registers the holders recorded in each workflow's `status.synchronization`, ignoring the current limit so that the in-memory state matches what is recorded. If a recorded hold cannot be re-established (for example the semaphore ConfigMap cannot be read at start-up), the lock is replaced by a `poisonedLock` that refuses every acquire with "lock <name> is in a poisoned state: <reason>; manual intervention required" until the next restart. The comment in `workflow/sync/poison.go` explains why: leaving the lock absent "would let a racer double-acquire". A lock name that cannot be decoded, or a database lock with no database session, is fatal at start-up instead.

For database locks the database is the source of truth. Controllers heartbeat into `sync_controller` (default every 60 s, `heartbeatSeconds`), a controller with no heartbeat for `inactiveControllerSeconds` (default 300) is ignored in queues, and "Held locks are never taken by another Workflow, even if the controller is inactive. You must manually intervene to release a held lock from a inactive controller." A running workflow whose recorded database hold is gone at start-up is failed with "Failed to re-establish synchronization lock at controller startup: ...".

### Managing limits through the Argo Server

The Argo Server has a sync API and the `argo sync` CLI (`docs/synchronization-config.md`, `docs/cli/argo_sync.md`) to create, read, update and delete semaphore limits. ConfigMap-backed limits are authorised with Kubernetes RBAC on `configmaps` in the target namespace; database-backed limits require `enableAPI: true` in the `synchronization` config and use workflow permissions as a proxy (create, get, update, delete on `workflows` in the namespace). Before v4.0.5 the ConfigMap provider performed no authorisation check at all: GHSA-xchc-cqwg-g76q (CVE-2026-42297, "Missing Authorization in Sync ConfigMap Provider", fixed in 4.0.5). At v4.1.7, `server/sync/sync_cm.go` calls `CanI` on `configmaps`. The server itself is covered in [[10 - The Argo Server]].

## Workflow restrictions

Everything so far limits how much runs. Workflow restrictions limit *what* runs. From the workflow-restrictions page (v2.9 and later):

- `templateReferencing: Strict`: "Only process Workflows using `workflowTemplateRef`. You can use this to require usage of WorkflowTemplates, disallowing arbitrary Workflow execution."
- `templateReferencing: Secure`: "Same as `Strict` *plus* enforce that a referenced WorkflowTemplate hasn't changed between operations. If a running Workflow's underlying WorkflowTemplate changes, the Workflow will error out."

```yaml
# not-validated: fragment of the workflow-controller-configmap data section
workflowRestrictions: |
  templateReferencing: Strict
```

### What the controller enforces

`setExecWorkflow` in `workflow/controller/operator.go` runs on every reconcile:

1. A Workflow without `workflowTemplateRef` is marked `Error` with "workflows must use workflowTemplateRef to be executed when the controller is in reference mode".
2. A Workflow with `workflowTemplateRef` may only set allow-listed fields. `ValidateUserOverrides` in `workflow/util/merge.go` compares every other `WorkflowSpec` field with its zero value and marks the Workflow `Error` with "fields [...] are not permitted when using workflowTemplateRef with templateReferencing restriction".
3. As defence in depth, `SanitizeUserWorkflowSpec` copies only allow-listed fields before `JoinWorkflowSpec` merges the user's spec, the WorkflowTemplate and `workflowDefaults` into `status.storedWorkflowSpec`.
4. Under `Secure`, on later reconciles the controller re-fetches the template, re-merges, and fails with "WorkflowSpec may not change during execution when the controller is set `templateReferencing: Secure`" if the result differs from the stored spec.

The allow-list at v4.1.7 is: `arguments`, `entrypoint`, `shutdown`, `suspend`, `activeDeadlineSeconds`, `priority`, `ttlStrategy`, `podGC`, `volumeClaimGC`, `archiveLogs`, `workflowMetadata`, `workflowTemplateRef`, `metrics` and `artifactGC`. Within `artifactGC`, the `podSpecPatch`, `serviceAccountName` and `podMetadata` sub-fields are always rejected (`artifactGCOverrideViolations`). The comment on `allowedUserOverrideFields` states the design: "Any field NOT in this set is blocked by default, ensuring new fields added to WorkflowSpec are denied until explicitly reviewed."

Operators can widen the list with the controller environment variable `WORKFLOW_USER_OVERRIDE_ALLOWLIST` (v4.1), a comma-separated list of YAML field names such as `podSpecPatch,volumes`. "An unknown field name fails the Controller at startup rather than being silently ignored", and the three `artifactGC` sub-fields stay blocked.

### How the allow-list came about

The allow-list replaced a much weaker check. Three published advisories show the history, and they are a good reminder to stay on patched releases:

| Advisory | What a submitter could do under `Strict` or `Secure` | Fixed in |
|---|---|---|
| GHSA-3wf5-g532-rcrr (CVE-2026-31892) | Set `podSpecPatch` on the Workflow and override the template's pod security settings | 4.0.2, 3.7.11 |
| GHSA-3775-99mw-8rp4 (CVE-2026-42296) | Set `hostNetwork`, `securityContext` or `serviceAccountName` on the Workflow when the template relied on defaults | 4.0.5, 3.7.14 |
| GHSA-48p8-g2fx-3wwm (CVE-2026-54526) | Set `artifactGC.podSpecPatch` and patch the artifact-GC pod | 4.0.6, 3.7.15 |

The lessons carry over to any design that merges user input over an admin template: deny by default, walk nested fields, and remember that fields a template leaves at their defaults are exactly the ones a merge lets the user fill in. The Argo Workflows threat model is in [[07 - Threat Model - Argo Workflows]].

### What restrictions do not do

- **They are enforced by the controller, after admission.** The API server accepts any valid Workflow; the controller then marks a non-compliant one `Error`. Nothing is created for it, but the object exists and shows up in listings.
- **They do not protect the templates.** `Strict` is only as strong as the RBAC on WorkflowTemplates and ClusterWorkflowTemplates. A user who can create or edit a WorkflowTemplate in their namespace can write any spec into it and reference it. Give submitters `create` on `workflows` and only `get`/`list` on templates.
- **They do not restrict what the template's own service account can do.** A hardened template that runs as a powerful service account is still powerful; restrictions only stop the submitter from changing it. Pod-level hardening is in [[09 - Executors, the Pod Model and Security Context]].
- **`Strict` does not pin a template version.** If the template changes while a workflow runs, `Strict` carries on with the spec stored in `status.storedWorkflowSpec` on the first reconcile (after that, `needsStoredWfSpecUpdate` only re-merges when `suspend` or `shutdown` change, and it merges against the stored spec, not a fresh copy of the template); `Secure` errors the workflow instead.
- **CronWorkflows are not exempt.** They create Workflows, so under `Strict` their `workflowSpec` must use `workflowTemplateRef` too ([[06 - WorkflowTemplates and CronWorkflows]]).

## Example

Ravi's shared cluster. Controller-wide limits, a lower limit for the batch namespace, a semaphore ConfigMap, a hardened release WorkflowTemplate with a workflow-level mutex and a template-level semaphore, and a Workflow that a developer submits under `Strict`.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: workflow-controller-configmap
  namespace: argo
data:
  parallelism: "60"
  namespaceParallelism: "20"
  resourceRateLimit: |
    limit: 10
    burst: 25
  workflowRestrictions: |
    templateReferencing: Strict
---
apiVersion: v1
kind: Namespace
metadata:
  name: batch
  labels:
    workflows.argoproj.io/parallelism-limit: "5"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: shared-limits
  namespace: pipelines
data:
  integration-db: "2"
  prod-deploy: "1"
---
apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: release
  namespace: pipelines
spec:
  entrypoint: main
  serviceAccountName: release-runner
  arguments:
    parameters:
      - name: service
        value: guestbook
      - name: version
  synchronization:
    mutexes:
      - name: release-guestbook
  parallelism: 10
  templates:
    - name: main
      dag:
        tasks:
          - name: integration
            template: integration-test
            arguments:
              parameters:
                - name: shard
                  value: "{{item}}"
            withItems: ["1", "2", "3", "4", "5", "6"]
          - name: deploy
            template: deploy
            depends: integration
    - name: integration-test
      inputs:
        parameters:
          - name: shard
      synchronization:
        semaphores:
          - configMapKeyRef:
              name: shared-limits
              key: integration-db
      container:
        image: registry.example.com/build/golang:1.25
        command: [sh, -c]
        args: ["go test -tags integration -run Shard$SHARD ./..."]
        env:
          - name: SHARD
            value: "{{inputs.parameters.shard}}"
    - name: deploy
      synchronization:
        semaphores:
          - configMapKeyRef:
              name: shared-limits
              key: prod-deploy
      container:
        image: registry.example.com/build/tools:1.4
        command: [sh, -c]
        args: ["deploy --service \"$SERVICE\" --version \"$VERSION\" --cluster prod"]
        env:
          - name: SERVICE
            value: "{{workflow.parameters.service}}"
          - name: VERSION
            value: "{{workflow.parameters.version}}"
---
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: release-guestbook-
  namespace: pipelines
spec:
  workflowTemplateRef:
    name: release
  priority: 10
  arguments:
    parameters:
      - name: version
        value: "1.8.2"
  ttlStrategy:
    secondsAfterCompletion: 86400
```

What happens:

- The submitted Workflow sets only allow-listed fields (`workflowTemplateRef`, `priority`, `arguments`, `ttlStrategy`), so it passes `ValidateUserOverrides`. Adding `serviceAccountName` or `podSpecPatch` to it would mark it `Error`.
- A second release of `guestbook` waits in `Pending` with "Waiting for pipelines/Mutex/release-guestbook lock. Lock status: 0/1" until the first finishes.
- Six integration shards are expanded, but only two hold the `integration-db` semaphore at once; the other four are `Pending` with `synchronizationStatus.waiting: pipelines/ConfigMap/shared-limits/integration-db`. Another team's workflow using the same semaphore competes in the same queue, ordered by priority.
- `priority: 10` puts this release ahead of default-priority workflows in the throttler queue and in both lock queues.
- Raising `integration-db` to `"4"` takes effect on the next check without a restart.

> [!info] Built from
> `argo-workflows` `docs/synchronization.md`, `docs/parallelism.md`, `docs/workflow-restrictions.md`, `docs/workflow-controller-configmap.yaml`, `examples/synchronization-tmpl-level.yaml` and `examples/synchronization-mutex-wf-level.yaml` at v4.1.7, checked against the `WorkflowTemplate` and `Workflow` full CRDs at v4.1.7. The `deploy` command stands in for your own deployment tool.

## Under the hood

The path at v4.1.7, in the order the code runs.

```mermaid
sequenceDiagram
    participant Q as processNextItem
    participant TH as multiThrottler
    participant OP as operate
    participant SM as sync.Manager
    participant ET as executeTemplate
    Q->>TH: Admit(key)
    TH-->>Q: false: postponed, Pending
    Q->>OP: admitted
    OP->>OP: setExecWorkflow: restrictions, stored spec
    OP->>SM: TryAcquire(wf, "", spec.synchronization)
    SM-->>OP: not acquired: Pending with waiting message
    OP->>ET: entrypoint, recursively
    ET->>ET: checkParallelism
    ET->>SM: TryAcquire(wf, nodeID, tmpl.synchronization)
    SM-->>ET: not acquired: node Pending, synchronizationStatus.waiting
    ET->>SM: Release when node fulfilled
    OP->>SM: ReleaseAll in persistUpdates when workflow fulfilled
```

**1. Throttler set-up** (`workflow/controller/controller.go`). `NewWorkflowController` builds the throttler with `NewMultiThrottler(parallelism, namespaceParallelism, queue)`. The informer handlers call `throttler.Add(key, priority, creationTimestamp)` for new workflows and `Remove` when a workflow completes or is deleted. `initManagers` calls `throttler.Init` with all `Running` workflows so they keep their slots across a restart.

**2. Admission** (`processNextItem`). Unless the workflow is being terminated, `throttler.Admit(key)` must return true or the workflow must already be `Running`; otherwise it is postponed. `Admit` returns true only for keys in the running set; every call also runs `queueThrottled`, which admits at most one waiting workflow (the best head across namespaces that are under their limit) and requeues it.

**3. Restrictions** (`setExecWorkflow`). Reference mode checks, `ValidateUserOverrides`, `setStoredWfSpec` with `SanitizeUserWorkflowSpec` and `JoinWorkflowSpec`, and the `Secure` re-merge comparison, as described above. All failures mark the workflow `Error`.

**4. Workflow-level lock** (`operate`). If `execWf.Spec.Synchronization` is set, `syncManager.TryAcquire(wf, "", ...)` runs. A retryable database error or transient API error leaves the workflow `Pending` with "Waiting to acquire the synchronization lock. ..." and requeues. Any other error fails it with "Failed to acquire the synchronization lock. ...". Not acquired: the phase stays (or becomes) `Pending` with the waiting message, and the controller logs "Workflow processing has been postponed due to concurrency limit".

**5. `TryAcquire`** (`workflow/sync/sync_manager.go`). Under the manager's mutex it expands the `Synchronization` into sync items, computes the holder key and the encoded lock names, then `prepAcquire` creates missing locks (`initializeSemaphore` reads the limit; `initializeMutex` uses a size-1 semaphore) and adds the holder to every lock's priority queue. For database locks it runs `tryAcquireImpl` inside a serializable transaction, retrying retryable errors and rolling back the in-memory status on failure. `tryAcquireImpl` first calls `checkAcquire` on every lock; only if all are acquirable does it call `tryAcquire` on each, record `LockAcquired` in `wf.Status.Synchronization` and emit `locks_taken_total`. Otherwise it records `LockWaiting` and returns the first lock's message and name.

**6. Template-level checks** (`executeTemplate` in `operator.go`). After the 30 s operation deadline and the template timeouts, `checkParallelism` compares active pods with `spec.parallelism` and active children with the template's and the boundary template's `parallelism`. Then, if the template has `synchronization`, `TryAcquire(wf, ResolveNodeID(nodeName), ...)` runs. Not acquired: the node is created `Pending` if needed and `markNodeWaitingForLock` sets `synchronizationStatus.waiting`; the function returns. Acquired: the waiting status is cleared and execution continues to memoization, retries and pod creation ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]).

**7. Release.** `executeTemplate` calls `syncManager.Release` when the node is found fulfilled, when a Retry node completes, or when the template errors without a retry that covers errors. `Release` removes the holder from the lock and from its queue, updates `status.synchronization`, and `prioritySemaphore.release` calls `notifyWaiters`, which requeues the next waiters with `SEMAPHORE_NOTIFY_DELAY`. When the workflow is fulfilled, `persistUpdates` calls `ReleaseAll`, which releases every recorded hold and removes every waiting entry of the workflow and its nodes.

**8. Background work.** `CheckWorkflowExistence` runs every minute and releases locks of deleted workflows. With a sync database, `backgroundNotifier` polls the state table (`pollSeconds`, default 5) and `dbControllerHeartbeat` writes the heartbeat. The lock gauges `locks_held` and `locks_pending` are computed at scrape time from the live lock state (`LockMetrics`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Many workflows `Pending`, "Workflow processing has been postponed because too many workflows are already running" | `parallelism` or the namespace limit reached; suspended or lock-waiting workflows still count | Raise the limit, lower `namespaceParallelism` for noisy namespaces, clean up suspended workflows |
| A low-priority workflow starts before a high-priority one | The high-priority one's namespace is at its namespace limit | Expected; adjust namespace limits |
| Namespace `parallelism-limit` label ignored | Controller cannot `get`/`list`/`watch` namespaces | Grant it, as the parallelism page says |
| Workflow `Pending` "Waiting for <ns>/Mutex/<name> lock. Lock status: 0/1" for hours | Another workflow holds it; or the holder is suspended, retrying with back-off, or waiting for something else | Find the holder in `status.synchronization` of other workflows; fix or stop it |
| A node never acquires a lock although `locks_held` shows a free slot | It is not at the front of the queue; a higher-priority or older waiter needs more locks | Look at `locks_pending` and the waiting workflows; reduce multi-lock sets |
| Workflow hangs with a template waiting for a mutex the workflow itself holds | Same lock at workflow and template level; different holder keys | Use different lock names per level |
| "Failed to get semaphore limit for <name>" | Semaphore size is `0` (closed gate), or unreadable | Set a positive size; check the ConfigMap |
| "Sync configuration key '<key>' not found in ConfigMap" | Wrong key or ConfigMap in the lock's namespace | Fix the key, or set `namespace` on the semaphore |
| "synchronization database session is not available" | Database lock used without a sync database configured | Configure `synchronization` in the controller ConfigMap, or use local locks |
| "lock <name> is in a poisoned state ...; manual intervention required" | A recorded hold could not be re-established at controller start-up | Fix the cause (for example the semaphore ConfigMap), then restart the controller |
| Workflow failed "Failed to re-establish synchronization lock at controller startup" | Its database hold disappeared while the controller was down | Resubmit; check heartbeats and `inactiveControllerSeconds` |
| Database lock never released after a controller was removed | Held locks of inactive controllers are never taken over | Delete its rows from `sync_controller` and `sync_state`, as the synchronization page shows |
| A tenant's workflows block another team's lock | Lock names and namespaces are not access-controlled | Agree lock names, or use separate controllers; do not rely on locks for isolation |
| Workflow `Error` "workflows must use workflowTemplateRef ..." | `Strict` or `Secure` is on and the Workflow is inline | Submit from a WorkflowTemplate |
| Workflow `Error` "fields [...] are not permitted when using workflowTemplateRef ..." | The submission sets a field outside the allow-list | Move the field into the template, or (deliberately) add it with `WORKFLOW_USER_OVERRIDE_ALLOWLIST` |
| Controller exits at start-up mentioning `WORKFLOW_USER_OVERRIDE_ALLOWLIST` | A name in it is not a `WorkflowSpec` field | Use YAML field names, for example `podSpecPatch` |
| Running workflows error after a template edit | `Secure` detects the spec change | Expected; version templates by name instead of editing in place |

## Debugging

- **Why is this workflow `Pending`?** `kubectl -n pipelines get wf <name> -o jsonpath='{.status.phase}{" "}{.status.message}{"\n"}'`. A throttling message means controller parallelism; "Waiting for ... lock" means a workflow-level lock.
- **Locks held and awaited by a workflow.** `kubectl -n pipelines get wf <name> -o jsonpath='{.status.synchronization}'` shows `semaphore.holding`, `semaphore.waiting`, `mutex.holding` and `mutex.waiting` with encoded lock names.
- **Nodes waiting for template locks.** `kubectl -n pipelines get wf <name> -o jsonpath='{range .status.nodes.*}{.displayName}{"\t"}{.phase}{"\t"}{.synchronizationStatus.waiting}{"\n"}{end}'`.
- **Who holds a mutex?** Search all workflows' status for the lock name: `kubectl get wf -A -o json | jq -r '.items[] | select(.status.synchronization.mutex.holding[]?.mutex == "pipelines/Mutex/release-guestbook") | .metadata.namespace + "/" + .metadata.name'`.
- **Database locks.** The synchronization page's queries: `SELECT * FROM sync_state WHERE held = true;`, the queue for one lock ordered by `priority DESC, time ASC`, and the join with `sync_controller` to find holds of inactive controllers.
- **Controller logs.** Throttling: "Workflow processing has been postponed due to max parallelism limit". Workflow locks: "Workflow processing has been postponed due to concurrency limit", "Failed to acquire the lock", "Released all acquired locks". Template locks: "TryAcquire" with `syncLockName`, "Could not acquire lock" with `lockName`, "Node acquired synchronization lock", "isn't at the front", "acquired", "Lock has been released", "semaphore resized". Start-up: "Sync manager initialized", "Sync manager initialized successfully", "poisoning lock". Parallelism: "workflow active pod spec parallelism reached", "template active children parallelism exceeded".
- **Metrics** (`argo_workflows_` prefix, v4.1): `locks_held{type,storage,lock_name,namespace}`, `locks_pending{...}` ("A sustained non-zero value alongside a held lock is the clearest signal of lock contention or an unreleased lock blocking other workflows"), `locks_taken_total{...}`, and `resource_rate_limiter_latency` for `resourceRateLimit`. `gauge{phase="Pending"}` shows throttled and lock-waiting workflows together.
- **Restrictions.** `kubectl -n pipelines get wf <name> -o jsonpath='{.status.message}'` shows the rejected fields; `kubectl -n argo get cm workflow-controller-configmap -o jsonpath='{.data.workflowRestrictions}'` shows the mode.

## When to use which control

| Need | Use | Avoid |
|---|---|---|
| Protect the cluster from too many concurrent workflows | `parallelism` in the controller ConfigMap | Per-workflow locks |
| Stop one namespace starving others | `namespaceParallelism` plus `parallelism-limit` labels | Relying on `priority` alone |
| Limit fan-out within one workflow | `spec.parallelism` or template `parallelism` | Semaphores (they work across workflows, with more overhead) |
| Never run two releases of one service at once | Workflow-level mutex named after the service | A template-level mutex on only the deploy step, if earlier steps also race |
| At most N concurrent users of an external system, across workflows | Template-level semaphore sized in a ConfigMap | `spec.parallelism`, which ignores other workflows |
| A manual gate that closes all runs of something | Semaphore with size `0`, raised to open | Suspending each workflow by hand |
| Coordinate across clusters or controllers | Database mutexes and semaphores | Local locks, which are per controller |
| Keep the API server healthy during huge fan-outs | `resourceRateLimit`, plus controller `--qps`/`--burst` ([[11 - Scaling and Operating Argo Workflows]]) | Very high parallelism with no rate limit |
| Only admin-approved definitions may run | `templateReferencing: Strict` plus RBAC that stops submitters writing templates | Restrictions without template RBAC |
| Also stop templates changing under running workflows | `templateReferencing: Secure` | Editing templates in place while runs are active |
| Hard isolation between tenants | Separate namespaces, service accounts and RBAC; separate controllers with instance IDs ([[01 - Workflow Concepts and Architecture]]) | Locks, which any submitter can name |

## Sources

- `argo-workflows` `docs/synchronization.md`, `docs/synchronization-config.md`, `docs/parallelism.md`, `docs/workflow-restrictions.md` at v4.1.7
- `argo-workflows` `docs/workflow-controller-configmap.md`, `docs/workflow-controller-configmap.yaml`, `docs/environment-variables.md`, `docs/metrics.md` (`locks_held`, `locks_pending`, `locks_taken_total`), `docs/new-features.md`, `docs/upgrading.md`, `docs/deprecations.md` at v4.1.7
- `argo-workflows` `docs/cli/argo_sync.md` at v4.1.7
- `argo-workflows` `examples/synchronization-tmpl-level.yaml`, `examples/synchronization-mutex-wf-level.yaml` at v4.1.7
- `argo-workflows` `config/config.go` at v4.1.7: `Parallelism`, `NamespaceParallelism`, `ResourceRateLimit`, `GetResourceRateLimit`, `WorkflowRestrictions`, `MustUseReference`, `MustNotChangeSpec`, `SyncConfig`
- `argo-workflows` `workflow/sync/multi_throttler.go` at v4.1.7: `NewMultiThrottler`, `Init`, `Add`, `Admit`, `Remove`, `queueThrottled`, `queueLess`
- `argo-workflows` `workflow/sync/sync_manager.go` at v4.1.7: `TryAcquire`, `prepAcquire`, `tryAcquireImpl`, `Release`, `ReleaseAll`, `Initialize`, `reestablishHolder`, `CheckWorkflowExistence`, `getHolderKey`, `initializeSemaphore`, `initializeMutex`
- `argo-workflows` `workflow/sync/semaphore.go`, `workflow/sync/mutex.go`, `workflow/sync/lock_name.go`, `workflow/sync/poison.go`, `workflow/sync/database_semaphore.go` at v4.1.7
- `argo-workflows` `workflow/controller/controller.go` at v4.1.7: `createSynchronizationManager` (`getSyncLimit`), `initManagers`, `newSemaphoreConfigMapInformer`, `processNextItem`, `semaphoreNotifyDelay`, `workflowExistenceCheckPeriod`
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `operate` (workflow-level lock, `ReleaseAll`), `executeTemplate`, `checkParallelism`, `markNodeWaitingForLock`, `setExecWorkflow`, `setStoredWfSpec`, `needsStoredWfSpecUpdate`, `ErrParallelismReached`
- `argo-workflows` `workflow/controller/ns_watcher.go` at v4.1.7: namespace `parallelism-limit` label
- `argo-workflows` `workflow/util/merge.go` at v4.1.7: `allowedUserOverrideFields`, `ConfigureUserOverrideAllowlistFromEnv`, `ValidateUserOverrides`, `SanitizeUserWorkflowSpec`, `artifactGCOverrideViolations`
- `argo-workflows` `server/sync/sync_cm.go`, `server/sync/sync_db.go` at v4.1.7
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go` at v4.1.7: `Synchronization`, `SemaphoreRef`, `Mutex`, `SynchronizationStatus`, `SemaphoreStatus`, `MutexStatus`, `NodeSynchronizationStatus`, `Template.HasParallelism`
- `argo-workflows` `manifests/base/crds/full/argoproj.io_workflows.yaml` at v4.1.7: `synchronization` schema
- GitHub security advisories for `argoproj/argo-workflows`, fetched from `https://api.github.com/repos/argoproj/argo-workflows/security-advisories` (read 2026-11-30): GHSA-xchc-cqwg-g76q, GHSA-3wf5-g532-rcrr, GHSA-3775-99mw-8rp4, GHSA-48p8-g2fx-3wwm

## Key takeaways

- Concurrency is limited in layers, checked in order: the controller throttler (`parallelism`, `namespaceParallelism`, namespace label), workflow-level locks, `spec.parallelism` and template `parallelism`, template-level locks, and the pod creation rate limit.
- Admitted workflows keep their throttler slot until they complete, even while suspended or waiting for locks.
- Mutexes are size-1 locks; semaphores take their size from a ConfigMap key (local) or the `sync_limit` table (database). Local locks are per controller; database locks are shared.
- Locks are named `<namespace>/Mutex/<name>`, `<namespace>/ConfigMap/<cm>/<key>` or `<namespace>/Database/<name>`; the namespace defaults to the workflow's and can be overridden, so locks are not a tenant boundary.
- Every lock has a priority queue (priority, then creation time, then key), and only the front waiter may acquire.
- Template-level locks on retried templates are held across all attempts and back-off; never take the same lock at workflow and template level.
- `templateReferencing: Strict` requires `workflowTemplateRef` and an allow-list of submitter fields; `Secure` also errors workflows whose template changed. Both depend on RBAC that stops submitters writing templates.

## Common misconceptions

- **"`parallelism` counts running pods."** The controller-level setting counts admitted workflows; `spec.parallelism` counts active pods inside one workflow.
- **"A free semaphore slot is taken by whoever asks first."** Only the head of the queue may take it.
- **"A mutex in my namespace is private to my namespace."** Any Workflow can name it with the `namespace` field.
- **"Locks survive anything because they are in the Workflow status."** Local locks live in controller memory and are rebuilt from status on start-up; an unrebuildable hold poisons the lock until the next restart.
- **"Strict mode means users can only run approved templates."** Only if they cannot create or edit WorkflowTemplates; otherwise they approve their own.
- **"The API server rejects non-compliant Workflows under Strict."** The controller marks them `Error` after they are created.
- **"Restrictions have always blocked `podSpecPatch` and friends."** They were bypassable until 4.0.2, 4.0.5 and 4.0.6 for different fields; the deny-by-default allow-list is recent.

## Self-check questions

1. Ravi sets `parallelism: "50"`. Ten workflows are suspended and fifteen are waiting for a workflow-level mutex. How many new workflows can start?
2. Two workflows in namespaces `team-a` and `team-b` both use `mutexes: [{name: deploy}]`. Do they share the lock? What if `team-b`'s sets `namespace: team-a`?
3. A semaphore ConfigMap key is set to `"0"`. What message do waiting nodes show, and how do you use this deliberately?
4. A template with a semaphore and `retryStrategy: {limit: "5", backoff: {duration: "5m"}}` fails three times. How long does it hold the semaphore?
5. Under `Strict`, a developer submits a Workflow with `workflowTemplateRef` and `serviceAccountName: admin-sa`. What happens, where, and with which message?
6. Why can a high-priority workflow that needs locks `a` and `b` delay a low-priority workflow that only needs `b`, even when `b` is free?
7. The controller restarts while the semaphore ConfigMap's namespace is temporarily unreadable. What happens to the semaphore and to workflows that want it?

> [!success]- Answers
> 1. At most twenty-five, and fewer if other workflows are also running: the ten suspended and fifteen lock-waiting workflows were admitted by the throttler and keep their slots, so at most 50 − 25 = 25 slots remain.
> 2. No: each defaults to its own workflow's namespace, giving `team-a/Mutex/deploy` and `team-b/Mutex/deploy`. With `namespace: team-a`, `team-b`'s workflow uses `team-a/Mutex/deploy` and shares (and can block) `team-a`'s lock.
> 3. "Failed to get semaphore limit for <ns>/ConfigMap/<cm>/<key>". A zero-sized semaphore is a closed gate: keep it at 0 to hold all runs, raise it to 1 (or more) to let them through, without editing any workflow.
> 4. From the first attempt until the Retry node finishes, including all back-off waits: the lock is taken for the Retry node before the retry logic runs and released only when the Retry node is fulfilled (or when an error is not going to be retried).
> 5. The API server accepts it. On the first reconcile `setExecWorkflow` runs `ValidateUserOverrides`, finds `ServiceAccountName` set outside the allow-list, and marks the Workflow `Error` with "fields [ServiceAccountName] are not permitted when using workflowTemplateRef with templateReferencing restriction". No pod is created.
> 6. Queues are per lock and only the front waiter may acquire. The high-priority workflow is at the front of `b`'s queue but cannot take `b` until `a` is also free, so the low-priority workflow behind it waits too. The synchronization page documents this head-of-line blocking.
> 7. `reestablishHolder` cannot initialise the semaphore, so it installs a poisoned lock that refuses every acquire with "lock ... is in a poisoned state: controller could not initialize lock at startup: ...; manual intervention required". Workflows that want it wait. After the ConfigMap is readable again, a controller restart rebuilds the lock cleanly.

## Exercises

1. Read `queueThrottled` and `namespaceAllows` in `workflow/sync/multi_throttler.go` and work out, for three namespaces with limits 2, 5 and the default 3 and a global limit of 8, the admission order of a given list of pending workflows with priorities and creation times.
2. Read `prioritySemaphore.checkAcquire` and `tryAcquire` in `workflow/sync/semaphore.go` and explain why `isSameWorkflowNodeKeys` compares only the workflow name, and what that means for several nodes of one workflow waiting on the same semaphore.
3. Design lock names and semaphore ConfigMaps for a platform where 12 teams deploy to 3 shared clusters, each cluster may run only one deployment at a time, and each team's staging database allows 4 concurrent test shards.
4. Read `ValidateUserOverrides` and `SanitizeUserWorkflowSpec` in `workflow/util/merge.go` and list which nested fields of allow-listed fields could still reach a pod spec. Compare your list with GHSA-48p8-g2fx-3wwm.
5. Write the RBAC (Roles and RoleBindings) that makes `templateReferencing: Strict` meaningful for a team namespace: who may create Workflows, who may change WorkflowTemplates, and who may edit the semaphore ConfigMaps.
6. Optional, on your own test cluster: run `examples/synchronization-tmpl-level.yaml` with the ConfigMap size at 1, watch `status.synchronization` and the node messages, then change the size to 3 while it runs.

## What changed in your mental model?

Before: concurrency in Argo Workflows is one `parallelism` number, and locks are a simple "only one at a time" switch. After: there are separate layers for workflows, pods in a workflow, named shared resources, and API load, checked in a fixed order on every reconcile. Locks are in-memory (or database) priority queues keyed by namespace and name, held by workflows or nodes, rebuilt from status on restart, and poisoned rather than guessed when that fails. Workflow restrictions are a controller-side admission rule over a deny-by-default field list, only as strong as the RBAC around WorkflowTemplates, and shaped by three recent bypass advisories.

## Can you explain this to a teammate?

A teammate wants to give each tenant a semaphore "so they cannot use more than five pods each" and turn on `Strict` "so tenants cannot run arbitrary pods". In two minutes, explain why a semaphore is the wrong tool for a per-tenant pod quota, what to use instead, and what else `Strict` needs before it stops arbitrary pods.

## Red-team this design

> A platform team runs one cluster-wide controller for twenty tenant namespaces. To share a scarce GPU pool they create a semaphore ConfigMap `gpu` in namespace `platform` with size 8, and tell tenants to reference it with `namespace: platform`. Releases use a workflow-level mutex `release` plus the same mutex on the deploy template "to be extra safe". `templateReferencing: Strict` is enabled; tenants have the `edit` ClusterRole in their namespaces. `parallelism` is unset. The controller is restarted nightly by a CronJob.

What can go wrong?

> [!success]- Discussion
> - **Shared GPU semaphore by name:** any tenant can reference `platform/ConfigMap/gpu/...`, take all eight slots with long or suspended workflows, or set a high `priority` to jump the queue. The semaphore is cooperative, not enforced. Use Kubernetes resource quotas and scheduling (or a broker service) for hard GPU limits, and treat the semaphore as a convenience.
> - **Same mutex at both levels:** the deploy template's holder key differs from the workflow's, so every release hangs at the deploy step until its deadline. Use one level, or different lock names.
> - **`Strict` with `edit`:** `edit` lets tenants create and modify WorkflowTemplates in their namespaces, so they can write any spec into a template and reference it. Remove write access to templates for submitters, and keep approved templates in a namespace they cannot write, or in ClusterWorkflowTemplates.
> - **No `parallelism`:** one tenant can submit thousands of workflows and flood the API server and the controller; add `parallelism`, `namespaceParallelism` and `resourceRateLimit`.
> - **Nightly restarts:** each restart rebuilds local locks from status. If the `platform` ConfigMap is briefly unreadable at start-up, the GPU semaphore is poisoned until the next restart, blocking every tenant for a day. Remove the restart job, and alert on "poisoning lock" and `locks_pending`.

## Common interview and system-design question

*"Design concurrency control for a shared batch-job platform: global limits, per-tenant fairness, and exclusive access to shared resources."* A strong answer separates admission control (how many jobs run at all, globally and per tenant, with a priority queue that respects tenant limits) from in-job fan-out limits and from named resource locks (mutexes and counted semaphores with configurable sizes, an ordered queue per lock, and explicit release on completion or deletion). It discusses where lock state lives (in memory and rebuilt from durable job status, or in a shared database with heartbeats for multi-cluster use), what happens on controller restart and failover, head-of-line blocking when one waiter needs several locks, and why locks are not a security boundary. Strong candidates add an admission rule that only approved job definitions run, with a deny-by-default list of overridable fields, and point out that such a rule is only as strong as write access to the definitions, as the Argo Workflows advisories on `templateReferencing` showed.

## What to build next

Read [[09 - Executors, the Pod Model and Security Context]], which looks inside the pods these limits let through: the `init`, `wait` and `main` containers, the emissary executor, pod security contexts, and the service accounts and RBAC every workflow pod runs with.

**Next:** [[09 - Executors, the Pod Model and Security Context]]
