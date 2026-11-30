#argocd #workflows #manifests #troubleshooting

# Workflow concepts and architecture

> [!abstract] What you will learn
> - What Argo Workflows is for, and why a run-to-completion engine is a different thing from Argo CD's continuous reconciliation.
> - The Workflow resource as both a definition and a running instance: templates, the entrypoint, the ten template types, and the node tree in `status.nodes`.
> - Workflow and node phases, how the entry node's phase becomes the workflow's phase, and what stop, terminate and suspend really do.
> - The components (workflow controller, Argo Server, `argo` CLI, the `argoexec` executor in every pod, eight CRDs, the controller ConfigMap, an optional database) and the install modes.
> - What changed in v4 compared with v3: full CRDs with CEL validation, removed fields, the removed Python SDK, and the v4.0.7 and v4.1 behaviour changes.
> - The controller's reconcile loop at v4.1.7, traced from `cmd/workflow-controller/main.go` through `processNextItem`, `operate`, `executeTemplate` and `persistUpdates`.
> - How to debug a workflow that will not start, will not finish, or fails before any pod runs.

## The problem

Asha's team builds a service that needs more than a container image to ship. Every merge has to compile, run unit and integration tests in parallel, build an image, scan it, and push it. Every night a data job has to fan out over a few hundred input files, process each one in its own pod, and merge the results. Neither of these is a long-running service. Each one starts, does work, and finishes, and the interesting state is "which steps have run, which failed, and what did they produce".

Kubernetes gives Asha a `Job`, which runs pods to completion, but a Job has no notion of "run B after A", "run these ten in parallel and then merge", "skip this step if the tests failed", or "pass the image digest from the build step to the scan step". Argo CD, which Ravi already runs, is the wrong tool too: it continuously drives the cluster towards the desired state in Git ([[02 - Desired State and Reconciliation Loops]]), and a pipeline run is not a desired state, it is an event with a beginning and an end.

Argo Workflows fills that gap. The project's README describes it as "an open source container-native workflow engine for orchestrating parallel jobs on Kubernetes", implemented as a Kubernetes custom resource definition (CRD). This chapter builds the mental model the rest of the module relies on: what a Workflow is, how its execution is recorded, which components do what, and how the controller turns a submitted Workflow into pods.

## Run to completion, not reconcile forever

The single most important difference from everything earlier in this book is the lifecycle.

| | Kubernetes Job | Argo CD Application | Argo Workflows Workflow |
|---|---|---|---|
| What the object describes | One pod template, run N times to completion | A desired state in Git | A graph of steps, run once to completion |
| Ends? | Yes, Complete or Failed | No, reconciled forever | Yes, Succeeded, Failed or Error |
| Ordering between units of work | None | Sync waves and hooks within one sync ([[06 - Sync Phases, Waves and Hooks]]) | Steps (sequential groups) or a DAG (directed acyclic graph, a set of tasks with "runs after" edges and no cycles) |
| Data passing | None | None | Parameters and artifacts between steps |
| Re-running | Create a new Job | Sync again | Submit a new Workflow, or `argo retry` / `argo resubmit` |
| Where progress lives | Job status counters | Application status | `status.nodes`, one entry per executed step |

A Workflow is created, runs, and finishes. The controller then stops working on it: `reconciliationNeeded` in `workflow/controller/controller.go` returns false once the label `workflows.argoproj.io/completed` is `true` (unless an artifact garbage-collection finalizer is still pending), and the informer filter drops it from the work queue. Nothing will "self-heal" a finished Workflow. That is why the GitOps-friendly objects in Argo Workflows are the reusable definitions, WorkflowTemplates and CronWorkflows ([[06 - WorkflowTemplates and CronWorkflows]]), not individual Workflow runs.

## The Workflow resource

The core concepts page says it plainly: a Workflow "defines the workflow to be executed" and "stores the state of the workflow", so it "should be treated as a 'live' object". Its `spec` is the program, its `status` is the execution record.

The spec has two parts that matter first:

- **`templates`**: a list of named templates. The concepts page says they "can be loosely thought of as 'functions'".
- **`entrypoint`**: the name of the template to run first, the "main" function.

Everything else in `WorkflowSpec` (`pkg/apis/workflow/v1alpha1/workflow_types.go`) configures how those templates run: `arguments`, `serviceAccountName`, `volumes` and `volumeClaimTemplates`, `parallelism`, `activeDeadlineSeconds`, `ttlStrategy`, `podGC`, `onExit` and `hooks`, `synchronization`, `retryStrategy`, `templateDefaults`, `podSpecPatch`, `securityContext`, `workflowTemplateRef`, and the runtime switches `suspend` and `shutdown`.

### Ten template types in two categories

A template must have exactly one type. `Template.GetType` lists them, and the controller dispatches on the result in `executeTemplate`:

| Category | Type | Field | What it does | Covered in |
|---|---|---|---|---|
| Definition: does work | Container | `container` | Runs one container in a pod | [[02 - Template Types]] |
| | Script | `script` | A container plus inline `source` written to a file and run | [[02 - Template Types]] |
| | Resource | `resource` | Gets, creates, applies, deletes, replaces or patches a Kubernetes object | [[02 - Template Types]] |
| | Container set | `containerSet` | Several containers in one pod, with dependencies between them | [[02 - Template Types]] |
| | Data | `data` | Lists and transforms artifact keys, in a pod | [[02 - Template Types]] |
| | HTTP | `http` | Makes an HTTP request, run by the agent, not in its own pod | [[02 - Template Types]] |
| | Plugin | `plugin` | Calls an executor plugin, run by the agent | [[02 - Template Types]] |
| | Suspend | `suspend` | Waits for a duration or for a manual resume; no pod | [[02 - Template Types]] |
| Invocator: calls other templates | Steps | `steps` | A list of lists: outer groups run in order, steps inside a group run in parallel | [[03 - Steps and DAGs]] |
| | DAG | `dag` | Tasks with dependencies; each runs when its dependencies allow | [[03 - Steps and DAGs]] |

The concepts page at the tag says "There are 9 types of templates" and does not list `data`. The code has ten: `validateTemplateType` in `workflow/validate/validate.go` counts `Container, ContainerSet, Steps, Script, Resource, DAG, Suspend, Data, HTTP, Plugin` and rejects zero ("template type unspecified") or more than one ("multiple template types specified"). The code wins.

Templates also form a recursion: a steps template calls templates, which can themselves be steps or DAG templates. The controller caps the nesting at 100 (`maxAllowedStackDepth` in `controller.go`); deeper recursion fails the node with `ErrMaxDepthExceeded` unless `DISABLE_MAX_RECURSION=true`.

### The node tree in `status.nodes`

Every time the controller executes a template it records a **node** in `status.nodes`, a map from node ID to `NodeStatus`. A node is one execution of one template at one place in the call tree. The node types (`NodeType` constants in `workflow_types.go`) are:

| Node type | Created for |
|---|---|
| `Pod` | A container, script, resource, container set or data template (they all run as a pod) |
| `Container` | One container inside a container set pod |
| `Steps` | A steps template invocation |
| `StepGroup` | One inner list of a steps template |
| `DAG` | A DAG template invocation |
| `TaskGroup` | A group of expanded DAG tasks (loops) |
| `Retry` | A template with a `retryStrategy`; its children are the attempts ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]) |
| `Skipped` | A step whose `when` was false, or an expansion over an empty list |
| `Suspend` | A suspend template |
| `HTTP`, `Plugin` | HTTP and plugin templates |

Each node carries `id`, `name`, `displayName`, `type`, `templateName` (or `templateRef`), `phase`, `boundaryID`, `children`, `outboundNodes`, `startedAt`, `finishedAt`, `message`, `inputs`, `outputs`, `resourcesDuration`, and for pod nodes `hostNodeName` and `podIP`.

Three of those fields explain how to read the tree:

- **`name`** is the path through the call tree. The root node is named after the Workflow. A step group is `<parent>[i]`, a step is `<parent>[i].<step>`, a DAG task is `<parent>.<task>` (`executeSteps` in `steps.go` builds the first two with `fmt.Sprintf("%s[%d]", ...)` and `"%s.%s"`). Loop expansions append `(index:value)`.
- **`id`** is derived from the name: `Workflow.NodeID` returns the Workflow name for the root node and otherwise `<workflow>-<FNV-1a 32-bit hash of the node name>`. If two different names collide on the 32-bit hash, v4.1.7 widens the second one to a 64-bit hash (`NodeID64`, `ResolveNode`) and logs "node name hash collision, using 64-bit node ID".
- **`boundaryID`** is the ID of the enclosing steps or DAG node. `displayName` is the node name with the boundary node's name and a leading `[i].` or `.` stripped (`initializeNode`, `stepsOrDagSeparator`), which is why the UI shows `build` and not `ci-abc12[0].build`.

`children` link a node to the nodes it started; `outboundNodes` on a steps or DAG node list its last executed leaves, which is how the next step group attaches to the right parents.

Pod names follow the v2 scheme by default (`DefaultPodNameVersion = PodNameV2` in `workflow/util/pod_name.go`, overridable with the `POD_NAMES` environment variable): `<workflow>-<template>-<hash>`, reusing the hash from the node ID, with the prefix shortened to fit the 63-character limit. The v1 scheme used the node ID itself.

```mermaid
flowchart TD
    R["ci-abc12<br/>type Steps"] --> G0["ci-abc12[0]<br/>type StepGroup"]
    G0 --> B["ci-abc12[0].build<br/>type Pod"]
    B --> G1["ci-abc12[1]<br/>type StepGroup"]
    G1 --> U["ci-abc12[1].unit-test<br/>type Pod"]
    G1 --> L["ci-abc12[1].lint<br/>type Pod"]
```

The edge from `build` to `[1]` is the outbound-node linking: `executeSteps` connects every outbound node of group `i-1` to group `i`.

## Phases

### Workflow phases

`WorkflowPhase` in `pkg/apis/workflow/v1alpha1/workflow_phase.go` has six values:

| Phase | Meaning (from the source comments) |
|---|---|
| `""` (Unknown) | Just created; the controller has not processed it yet |
| `Pending` | "pending some set-up - rarely used": postponed by parallelism or a lock, or waiting for a PVC |
| `Running` | "any node has started; pods might not be running yet, the workflow maybe suspended too" |
| `Succeeded` | Finished successfully |
| `Failed` | Finished with a failure; "it maybe that the workflow was terminated" |
| `Error` | Finished because of an error other than a step failing (invalid spec, controller error, timeout of the operation) |

`Completed()` is true for the last three. At the end of `operate`, the controller maps the entry node's phase to the workflow phase:

| Entry node phase | Workflow phase |
|---|---|
| `Pending` | `Pending` |
| `Running` | `Running` |
| `Succeeded`, `Skipped`, `Omitted` | `Succeeded` |
| `Failed` | `Failed` |
| `Error` | `Error` |

If the main graph succeeded but the exit handler failed or errored, the workflow becomes `Failed` or `Error`. Status writes also maintain two labels on the Workflow: `workflows.argoproj.io/phase` (current phase, for filtering) and `workflows.argoproj.io/completed` (`false` until a terminal phase, then `true`), plus a `Completed` condition in `status.conditions` (`markWorkflowPhase`).

### Node phases

`NodePhase` has seven values: `Pending`, `Running`, `Succeeded`, `Skipped`, `Failed` ("Node or child of node exited with non-0 code"), `Error` ("Node had an error other than a non 0 exit code") and `Omitted` ("Node was omitted because its `depends` condition was not met (only relevant in DAGs)"). The difference between `Failed` and `Error` matters for retries and for `continueOn` ([[03 - Steps and DAGs]]).

### Stop, terminate, suspend

| Action | What it changes | Effect |
|---|---|---|
| `argo suspend` | `spec.suspend: true` | `operate` returns early ("workflow suspended"): no new nodes start; running pods keep running |
| `argo resume` | Clears `spec.suspend`, or resumes suspend-template nodes | Execution continues |
| `argo stop` | `spec.shutdown: Stop` | No new nodes, running pods are stopped, exit handlers still run ("Stop a workflow but still run exit handlers") |
| `argo terminate` | `spec.shutdown: Terminate` | No new nodes, running pods are stopped, exit handlers do not run ("Immediately stop a workflow and do not run any exit handlers") |

`ShutdownStrategy.ShouldExecute` in `workflow_types.go` encodes the difference: `Terminate` returns false for everything, `Stop` returns true only for exit-handler nodes. `TerminateWorkflow` and `StopWorkflow` in `workflow/util/util.go` patch `spec.shutdown`; the CLI, the UI and the API all go through them.

### What Argo CD sees

If a Workflow object is managed by Argo CD (for example as a sync hook), gitops-engine's built-in health check `getArgoWorkflowHealth` (`gitops-engine/pkg/health/health_argo.go` in `argo-cd` at v3.6.3) maps `status.phase` `""`, `Pending` and `Running` to `Progressing`, `Succeeded` to `Healthy`, and `Failed` and `Error` to `Degraded` ([[09 - Health Assessment and Lua Health Checks]]).

## The components

```mermaid
flowchart LR
    subgraph CTRL["argo namespace"]
        WC["workflow-controller<br/>Deployment, leader-elected"]
        AS["argo-server<br/>Deployment, API and UI, port 2746"]
        CM["workflow-controller-configmap"]
    end
    subgraph WNS["workflow namespace"]
        WF["Workflow"]
        P1["Workflow pods<br/>init, wait, main"]
        AG["Agent pod<br/>HTTP and plugin templates"]
        TR["WorkflowTaskResult"]
        TS["WorkflowTaskSet"]
    end
    DB[("Optional SQL database<br/>archive, offloaded nodes")]
    CLI["argo CLI, UI, API clients"] -->|"Kubernetes API mode"| WF
    CLI -->|"Argo Server mode"| AS
    AS -->|"creates, reads"| WF
    AS -.->|"archive queries"| DB
    WC -->|"watches, updates"| WF
    WC -->|"creates, deletes"| P1
    WC -->|"creates"| AG
    WC -->|"writes tasks"| TS
    P1 -->|"wait container reports outputs"| TR
    AG -->|"writes results"| TS
    WC -->|"reads"| TR
    WC -.->|"reads config"| CM
    WC -.->|"archive, offload"| DB
```

The architecture page says there are "two Deployments: Workflow Controller and Argo Server. The former does all of the reconciling, and the latter serves the API", and that "the Controller can be used stand alone".

| Component | What it is | Needed? |
|---|---|---|
| Workflow controller | `cmd/workflow-controller`, the reconciler for Workflows, CronWorkflows, pod clean-up, TTL deletion, archiving | Yes |
| Argo Server | `argo server`: REST and gRPC API, the UI, SSO, webhooks, archive access ([[10 - The Argo Server]]) | Optional; required for the UI, the archive through the CLI, and large-workflow support in the CLI |
| `argo` CLI | Submits, watches, stops, retries, lints. Talks to the Kubernetes API directly by default ("Kubernetes API Mode (default)") or to the Argo Server when `ARGO_SERVER` is set | Optional but the normal user interface |
| `argoexec` | The executor binary, injected into every workflow pod. In the default layout an `init` container fetches inputs, the user's `main` container runs under `argoexec emissary`, and a `wait` container saves outputs ([[09 - Executors, the Pod Model and Security Context]]) | Yes, automatically |
| Agent pod | One per workflow that uses HTTP or plugin templates; runs those templates outside a per-step pod ([[02 - Template Types]]) | Only for HTTP and plugin templates |
| `workflow-controller-configmap` | Controller configuration: parallelism limits, artifact repository, executor settings, workflow defaults, persistence, instance ID (`common.ConfigMapName`) | Yes (the shipped one is empty) |
| SQL database | PostgreSQL or MySQL, for the workflow archive and for offloading node status that is too large ([[11 - Scaling and Operating Argo Workflows]]) | Optional |

### The eight CRDs

All are in API group `argoproj.io`, version `v1alpha1` (`pkg/apis/workflow/register.go`, `manifests/base/crds/full/`):

| Kind | Short name | Who writes it | Purpose |
|---|---|---|---|
| `Workflow` | `wf` | Users, CronWorkflows, Argo Events, the Argo Server | One run |
| `WorkflowTemplate` | `wftmpl` | Users | Reusable, namespaced templates ([[06 - WorkflowTemplates and CronWorkflows]]) |
| `ClusterWorkflowTemplate` | `clusterwftmpl`, `cwft` | Platform admins | Cluster-wide templates |
| `CronWorkflow` | `cronwf`, `cwf` | Users | Creates Workflows on schedules |
| `WorkflowEventBinding` | `wfeb` | Users | Maps events received by the Argo Server to Workflow submissions ([[10 - The Argo Server]]) |
| `WorkflowTaskSet` | `wfts` | Controller and agent | HTTP and plugin tasks for the agent, and their results |
| `WorkflowTaskResult` | none | The `wait` container | Outputs (parameters, artifacts, logs) reported by each pod |
| `WorkflowArtifactGCTask` | `wfat` | Controller and GC pods | Artifact deletion work ([[05 - Artifacts and Artifact Repositories]]) |

`WorkflowTaskResult` is why the executor needs only a tiny Role. The Workflow RBAC page gives the minimum for v3.4 and later as `create` and `patch` on `workflowtaskresults`: the pod reports its outputs through its own small object, and the controller copies them into `status.nodes`. Pods never write the Workflow itself.

### Install modes

`docs/installation.md` describes three:

- **Cluster install** (the default release manifests, `manifests/cluster-install`): the controller watches Workflows in every namespace, using the `argo-cluster-role` ClusterRole.
- **Namespace install** (`manifests/namespace-install`): the controller runs with `--namespaced` and only executes Workflows in its own namespace.
- **Managed namespace install**: `--namespaced --managed-namespace=<ns>` runs the controller in one namespace and executes Workflows in another. `cmd/workflow-controller/main.go` ignores `--managed-namespace` with a warning unless `--namespaced` is also set.

Several controllers can share a cluster by setting `instanceID` in each controller's ConfigMap. Each controller then only lists and watches Workflows and pods whose `workflows.argoproj.io/controller-instanceid` label equals its ID; a controller with no instance ID only sees objects without that label (`InstanceIDRequirement` in `workflow/util/util.go`). The leader-election Lease is named `workflow-controller`, or `workflow-controller-<instanceID>` when an ID is set.

The default controller ClusterRole is worth reading once (`manifests/cluster-install-no-crds/workflow-controller-rbac/workflow-controller-clusterrole.yaml`): full control of pods and `pods/exec` in every namespace, read on ConfigMaps and namespaces, create and delete on PVCs and PodDisruptionBudgets, full control of Workflows, WorkflowTaskSets and CronWorkflows, read on templates, and `get` on only one named Secret cluster-wide (`argo-workflows-agent-ca-certificates`), plus `get` on Secrets in its own namespace through a Role. Security implications are in [[07 - Threat Model - Argo Workflows]].

## What changed in v4

Readers coming from v3 should not assume v3 behaviour. From `docs/upgrading.md`, `docs/deprecations.md` and `docs/new-features.md` at v4.1.7:

| Change | Since | What it means |
|---|---|---|
| Full CRDs by default | v4.0 | Release manifests ship CRDs "with full validation information", applied with server-side apply because of Kubernetes size limits. `kubectl explain` and Validating Admission Policy now work on Argo kinds. Existing installs with the minimal CRDs keep working without those features. An `argo-workflows-crdinstaller` image (v4.1) installs full CRDs for tooling that cannot do server-side apply |
| CEL validation in the CRDs | v4.0 (full CRDs) | The API server itself rejects some mistakes, for example a template with more than one type ("template must have at most one template type"), `timeout` or `activeDeadlineSeconds` on steps or DAG templates, `depends` together with `dependencies` or `continueOn`. To stay inside Kubernetes's CEL cost budget the schema also caps `spec.templates` at 200 items, DAG `tasks` at 200, input parameters at 500 and Prometheus metrics at 100; the source calls these "an artificial limit to limit CEL validation costs" and says the minimal CRDs avoid them if they block real workflows (`workflow_types.go`, "Note on CEL validation costs") |
| Removed fields | v4.0 | `schedule` in CronWorkflows (use `schedules`), `mutex` and `semaphore` (use `mutexes` and `semaphores`), and `podPriority`. `argo convert` rewrites old manifests |
| Python SDK removed | v4.0 | Migrate to Hera, the community Python SDK the upgrade guide recommends |
| Logging levels | v4.0 | Only `debug`, `info`, `warn`, `error` |
| Skipped and omitted outputs resolve | v4.0.7 | A reference to an output of a skipped or omitted step now resolves to the producer's `valueFrom.default`, or is treated as absent; an unhandled absent reference fails the node instead of hanging ([[03 - Steps and DAGs]], [[04 - Parameters, Variables and Expressions]]) |
| `nil` output expressions fail | v4.0.7 | An output `valueFrom.expression` that evaluates to `nil` fails the node unless it has a `valueFrom.default`; it used to produce the string `<nil>` |
| `managedFields` stripped from informer caches | v4.1 | Lower controller memory; no change to stored objects |
| `INFORMER_WRITE_BACK` removed | v4.1 | Safe to delete from your configuration |
| Init-less pod layout, Beta | v4.1 | Opt-in `initlessPod.enabled: true` replaces `init` and `wait` with one `supervisor` container, using Kubernetes image volumes ([[09 - Executors, the Pod Model and Security Context]]) |
| `pendingTimeout` on templates | v4.1 | Fails a node that stays `Pending` too long ([[02 - Template Types]]) |

## Example

Asha's CI run as a Workflow, with the service account it runs as. The Role grants only what the executor needs.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ci-runner
  namespace: pipelines
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: executor
  namespace: pipelines
rules:
  - apiGroups: ["argoproj.io"]
    resources: ["workflowtaskresults"]
    verbs: ["create", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ci-runner-executor
  namespace: pipelines
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: executor
subjects:
  - kind: ServiceAccount
    name: ci-runner
    namespace: pipelines
---
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: ci-
  namespace: pipelines
  labels:
    app.kubernetes.io/part-of: guestbook
spec:
  entrypoint: main
  serviceAccountName: ci-runner
  activeDeadlineSeconds: 3600
  ttlStrategy:
    secondsAfterSuccess: 3600
    secondsAfterFailure: 86400
  podGC:
    strategy: OnPodSuccess
  arguments:
    parameters:
      - name: revision
        value: main
  templates:
    - name: main
      steps:
        - - name: build
            template: go
            arguments:
              parameters:
                - name: cmd
                  value: "go build ./..."
        - - name: unit-test
            template: go
            arguments:
              parameters:
                - name: cmd
                  value: "go test ./..."
          - name: lint
            template: go
            arguments:
              parameters:
                - name: cmd
                  value: "go vet ./..."
    - name: go
      inputs:
        parameters:
          - name: cmd
      container:
        image: registry.example.com/build/golang:1.25
        command: [sh, -c]
        args: ["echo building {{workflow.parameters.revision}} && {{inputs.parameters.cmd}}"]
        resources:
          requests:
            cpu: 500m
            memory: 512Mi
```

Submit it with `argo submit -n pipelines ci.yaml --watch`, or with `kubectl create -f ci.yaml` (not `kubectl apply`, which needs a fixed `metadata.name` and this manifest uses `generateName`). When it finishes, `status` looks like this excerpt (node IDs are `ci-abc12-` followed by the FNV-1a hash of each node name, shown here as placeholders):

```yaml
# not-validated: illustrative status excerpt with placeholder IDs
status:
  phase: Succeeded
  startedAt: "2026-11-30T09:00:00Z"
  finishedAt: "2026-11-30T09:03:10Z"
  progress: 3/3
  conditions:
    - type: PodRunning
      status: "False"
    - type: Completed
      status: "True"
  nodes:
    ci-abc12:
      id: ci-abc12
      name: ci-abc12
      displayName: ci-abc12
      type: Steps
      templateName: main
      phase: Succeeded
      children: [ci-abc12-<hash of "ci-abc12[0]">]
      outboundNodes: [ci-abc12-<hash of "ci-abc12[1].unit-test">, ci-abc12-<hash of "ci-abc12[1].lint">]
    ci-abc12-<hash of "ci-abc12[0].build">:
      name: ci-abc12[0].build
      displayName: build
      type: Pod
      templateName: go
      boundaryID: ci-abc12
      phase: Succeeded
      hostNodeName: worker-3
      inputs:
        parameters:
          - name: cmd
            value: go build ./...
      outputs:
        exitCode: "0"
      children: [ci-abc12-<hash of "ci-abc12[1]">]
```

The pod for the build step is named `ci-abc12-go-<hash>`: Workflow name, template name, and the same hash as the node ID.

> [!info] Built from `docs/workflow-concepts.md`, `docs/workflow-rbac.md`, `docs/walk-through/steps.md` and `docs/kubectl.md` at v4.1.7, and checked against the v4.1.7 full CRDs. The status excerpt follows `WorkflowStatus` and `NodeStatus` in `pkg/apis/workflow/v1alpha1/workflow_types.go`; IDs are placeholders because they are hashes.

## Under the hood

The path from a running controller process to pods, in the order the code runs at v4.1.7.

```mermaid
sequenceDiagram
    participant API as Kubernetes API
    participant INF as Workflow and pod informers
    participant Q as workflow_queue
    participant W as processNextItem
    participant OP as operate
    API->>INF: Workflow added or updated, pod changed
    INF->>Q: namespace/name key
    Q->>W: key (one worker per key at a time)
    W->>W: key lock, stale check, completed check, throttler.Admit
    W->>OP: newWorkflowOperationCtx, hydrate nodes
    OP->>OP: setExecWorkflow: merge template and defaults, validate once
    OP->>OP: taskResultReconciliation, podReconciliation
    OP->>OP: executeTemplate(entrypoint), recursively
    OP->>API: create pods, PVCs, agent pod, task sets
    OP->>API: persistUpdates: Update Workflow (compress or offload nodes if large)
```

**1. Process start and leader election** (`cmd/workflow-controller/main.go`). Flags set the worker counts: `--workflow-workers` 32, `--workflow-ttl-workers` 4, `--pod-cleanup-workers` 4, `--cron-workflow-workers` 8, `--workflow-archive-workers` 8, and Kubernetes client `--qps` 20 and `--burst` 30. Every flag can also be set as an `ARGO_`-prefixed environment variable (viper with `SetEnvPrefix("ARGO")`). Unless `LEADER_ELECTION_DISABLE=true`, the process requires `LEADER_ELECTION_IDENTITY` (the shipped Deployment sets it to the pod name) and runs `leaderelection.RunOrDie` on a Lease with duration 15 s, renew deadline 10 s and retry period 5 s (each overridable by `LEADER_ELECTION_LEASE_DURATION`, `_RENEW_DEADLINE`, `_RETRY_PERIOD`). Only the leader calls `wfController.Run`; standbys serve a dummy metrics endpoint. `/healthz` is served on port 6060 and metrics on 9090.

**2. `NewWorkflowController`** (`workflow/controller/controller.go`) loads the ConfigMap, creates metrics and tracing, and builds two queues: `workflow_queue`, rate-limited by `fixedItemIntervalRateLimiter`, and `workflow_archive_queue`. The fixed limiter returns the same delay for every requeue: `DEFAULT_REQUEUE_TIME`, default 10 s (`rate_limiters.go`; the comment explains the trade-off between informer staleness and progress speed for short nodes). It also builds the throttler from `parallelism` and `namespaceParallelism` ([[08 - Synchronization, Parallelism and Workflow Restrictions]]).

**3. `Run`** reloads the ConfigMap (it may have changed while this replica was a standby), initialises the database if persistence is configured, and starts informers for Workflows (as unstructured objects, so a Workflow that cannot be decoded can still be marked failed), WorkflowTemplates, ClusterWorkflowTemplates, ConfigMaps, WorkflowTaskSets, WorkflowArtifactGCTasks, WorkflowTaskResults and pods. The pod informer only watches pods with a `workflows.argoproj.io/workflow` label and `workflows.argoproj.io/completed=false` (`newWorkflowPodWatch` in `workflow/controller/pod/controller.go`). After the caches sync it starts the garbage collectors, the TTL controller, the cron controller and the 32 workflow workers.

**4. Events become keys.** `addWorkflowInformerHandlers` filters out completed Workflows, adds new ones with `AddAfter(key, initialDelay)` and registers them with the throttler, and requeues updated ones (rate-limited) only when the `resourceVersion` changed. Pod events go through `enqueueWfFromPodLabel`, which reads the `workflows.argoproj.io/workflow` label and requeues that Workflow; only "significant" pod changes count (`significantPodChange`: node name, phase, message, IP, deletion, labels, annotations, container states, conditions).

**5. `processNextItem`** takes a key and:
- locks it (`workflowKeyLock`), so although there are 32 workers, one Workflow is only ever processed by one worker at a time. That is what the architecture page means by "the controller only ever processes a single Workflow at a time";
- skips stale informer copies (`isOutdated`), and ignores completed Workflows;
- re-adds the key with `AddAfter(key, 20 * time.Minute)` (`workflowResyncPeriod`) so every incomplete Workflow is reconciled at least every 20 minutes even with no events;
- asks the throttler to admit it. A non-running Workflow over the parallelism limit is postponed; if it had no phase yet it is marked `Pending` with "Workflow processing has been postponed because too many workflows are already running";
- hydrates node status from the compressed field or the offload table, then calls `operate`, recording `operation_duration_seconds`.

**6. `operate`** (`workflow/controller/operator.go`), in order:
- `setExecWorkflow` builds the execution spec. With `workflowTemplateRef` it merges the Workflow, the referenced template and `workflowDefaults` into `status.storedWorkflowTemplateSpec`; otherwise it applies `workflowDefaults` to the Workflow. On the first reconcile (phase `""`) it runs `validate.Workflow`; a validation error marks the Workflow `Failed` with "invalid spec: ...". The Argo Server and `argo submit` run the same validator before creating the object (`server/workflow/workflow_server.go`, `workflow/util/util.go`), so most users see validation errors at submit time, but a Workflow created with `kubectl` is validated only here.
- resolves the artifact repository, reconciles `WorkflowTaskResult`s into node outputs, and runs artifact GC if the Workflow is done.
- acquires the workflow-level synchronization lock if `spec.synchronization` is set.
- on the first reconcile: creates the PodDisruptionBudget if configured, marks the Workflow `Running`, and schedules a requeue at `activeDeadlineSeconds`. On later reconciles: `podReconciliation` lists the Workflow's pods and turns pod status into node status (`assessNodeStatus`).
- returns early if `spec.suspend` is true.
- creates PVCs from `volumeClaimTemplates`.
- calls `executeTemplate` for the entrypoint with node name equal to the Workflow name. `executeTemplate` resolves the template (local, `templateRef`, or inline), merges `templateDefaults`, substitutes arguments, returns early if the node is already fulfilled, checks the 30 s operation deadline (`MAX_OPERATION_TIME`; when it is exceeded the Workflow is requeued and continues next time), checks template timeouts, parallelism, synchronization and memoization, and then dispatches on `GetType` to `executeContainer`, `executeSteps`, `executeDAG` and the rest. Steps and DAG templates call `executeTemplate` again for their children.
- maps the entry node phase to a workflow phase, runs workflow-level lifecycle hooks and reconciles the agent's task set, runs the `onExit` handler once the main graph is fulfilled, marks the final phase, and deletes PVCs.

**7. `persistUpdates`** runs once at the end of `operate` (it is deferred) and only if something changed. It compresses `status.nodes` into `status.compressedNodes` when the Workflow JSON exceeds `MAX_WORKFLOW_SIZE` (default 1 MiB, `workflow/packer/packer.go`) and offloads them to the database if it is still too large and offloading is configured (`hydrator.Dehydrate`). It then calls `Update` on the Workflow. On a conflict it re-reads the latest version and re-applies its changes (`reapplyUpdate`). After a successful write it records node phase-change events, deletes task results for finished Workflows, and queues completed pods for labelling and clean-up. The comment is explicit: "It is important that we *never* label pods as completed until we successfully updated the workflow".

**8. Completion.** `markWorkflowPhase` with a terminal phase sets `finishedAt`, the `Completed` condition and `workflows.argoproj.io/completed: "true"`, deletes the PDB, marks the Workflow for archiving if the archive is on, and deletes the agent pod. It refuses to mark the Workflow complete while task results are still outstanding or daemon steps are still running. From then on the informer filter drops the Workflow; the TTL controller deletes it when `ttlStrategy` says so, and the pod controller deletes pods according to `podGC`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Workflow stays with no phase forever; no pods | Controller not running, not leader, or watching a different scope: wrong instance ID label, namespaced controller in another namespace | Check the controller pod and logs, `is_leader`, the `controller-instanceid` label against `instanceID` in the ConfigMap |
| Phase `Pending`, message "Workflow processing has been postponed because too many workflows are already running" | `parallelism` or `namespaceParallelism` in the controller ConfigMap reached | Wait, raise the limit, or use priorities ([[08 - Synchronization, Parallelism and Workflow Restrictions]]) |
| Phase `Failed` immediately, message starting "invalid spec:" | Validation failed on the first reconcile (often a Workflow created with `kubectl`, which skips client-side validation) | Run `argo lint` on the manifest before applying |
| `kubectl apply` rejects the Workflow with a CEL message such as "template must have at most one template type" | v4 full CRDs validate at admission | Fix the manifest; this is the API server, not the controller |
| A large generated Workflow is rejected at admission for too many templates or tasks | v4 full-CRD limits (200 templates, 200 DAG tasks, 500 input parameters) | Split it into nested templates or WorkflowTemplates; the source notes that minimal CRDs avoid these limits if needed |
| Every step fails with a permissions error writing `workflowtaskresults` | The workflow's service account lacks `create` and `patch` on `workflowtaskresults` (or the namespace `default` service account is used) | Bind the executor Role to a dedicated service account and set `serviceAccountName` |
| Phase `Running`, all pods `Pending` | Unschedulable pods, missing image pull secrets, quota. The `gauge` metric doc warns "A workflow can be stuck in `Running` with pending pods for a long time" | `kubectl describe pod`; set `pendingTimeout` (v4.1) or `activeDeadlineSeconds` |
| Workflow takes many seconds between short steps | Each requeue waits `DEFAULT_REQUEUE_TIME` (10 s) | Lower it (the source suggests "as low as 2s" for short nodes) at the cost of more API load |
| Controller pod restarted by its liveness probe | `/healthz` fails when, on the leader, unreconciled Workflows (no phase label) are older than `HEALTHZ_AGE` (5 min) and none made progress since the last check | Look for why reconciliation stalled: API throttling, a crash loop, a stuck worker |
| "workflow is longer than maximum allowed size" | Node status exceeds 1 MiB even after compression and no offload database is configured | Configure persistence with node status offloading, or reduce node count ([[11 - Scaling and Operating Argo Workflows]]) |
| Stop did not run cleanup | `argo terminate` was used | Use `argo stop` when exit handlers must run |
| Finished Workflows pile up | No `ttlStrategy` and no default TTL | Set `ttlStrategy` per Workflow or in `workflowDefaults` |

## Debugging

- **Overview of one run.** `argo get -n pipelines @latest` shows phase, duration, progress, and the node tree with pod names and messages. `argo watch` follows it live. `argo logs -n pipelines @latest` prints logs of all pods.
- **Raw status.** `kubectl -n pipelines get wf ci-abc12 -o jsonpath='{.status.phase}{" "}{.status.message}{"\n"}'`; node tree: `kubectl -n pipelines get wf ci-abc12 -o jsonpath='{range .status.nodes.*}{.displayName}{"\t"}{.type}{"\t"}{.phase}{"\t"}{.message}{"\n"}{end}'`. If `.status.nodes` is empty but `.status.compressedNodes` is set, the nodes are compressed; use `argo get`, which decompresses.
- **Pods of a run.** `kubectl -n pipelines get pods -l workflows.argoproj.io/workflow=ci-abc12`; the user container is `main` (`kubectl logs <pod> -c main`), the executor's output saving is in `wait`.
- **Filter by phase.** `kubectl get wf -A -l workflows.argoproj.io/phase=Running`, or `-l workflows.argoproj.io/completed=false`.
- **Lint before submitting.** `argo lint ci.yaml` runs the same `validate.Workflow` checks the controller runs (`--offline` lints without contacting a cluster, resolving template references only from the files given).
- **Controller logs.** Each reconcile logs "Processing workflow" with `phase` and `resourceVersion`, phase changes log "updated phase" with `fromPhase` and `toPhase`, writes log "Workflow update successful", conflicts log "Re-applying updates on latest version and retrying update", and throttling logs "Workflow processing has been postponed due to max parallelism limit". At start-up "Starting Workflow Controller" logs the instance ID and `defaultRequeueTime`, and "Current Worker Numbers" logs the worker counts.
- **Events.** Workflow events are on by default (`workflowEvents.enabled` unset means enabled): `WorkflowRunning`, `WorkflowSucceeded`, `WorkflowFailed`, `WorkflowTimedOut`, and per-node phase events. `kubectl -n pipelines get events --field-selector involvedObject.name=ci-abc12`.
- **Metrics** (port 9090, `/metrics`, served over HTTPS with a self-signed certificate by default; the base manifests install no metrics Service, only the quick-start manifests reference `workflow-controller-metrics`, see [[11 - Scaling and Operating Argo Workflows]]; names prefixed `argo_workflows_`): `gauge{phase}` (Workflows per phase), `queue_depth_gauge{queue_name}` (if it grows, "the workflow controller is not keeping up"), `queue_latency`, `operation_duration_seconds`, `workers_busy_count`, `error_count{cause}` (for example `OperationPanic`), `pod_missing`, `is_leader`, `deprecated_feature`.

## When to use Argo Workflows

| Need | Choose | Why |
|---|---|---|
| Keep a service's manifests in sync with Git | Argo CD | Continuous reconciliation, drift detection ([[01 - Argo CD Architecture Overview]]) |
| A single batch task with retries | Kubernetes `Job` | No extra controller needed |
| Multi-step pipelines, fan-out and fan-in, data passing, conditionals | Argo Workflows | Steps and DAG templates, parameters, artifacts |
| CI in the cluster that builds and tests in pods | Argo Workflows (often triggered by Argo Events, [[01 - Event-Driven Architecture with Argo Events]]) | Each step is a container with its own image and resources |
| Pre- or post-deploy jobs during an Argo CD sync | Argo CD hooks, which can be Jobs or Workflows ([[06 - Sync Phases, Waves and Hooks]]) | The hook's health gates the sync |
| Progressive delivery with metric analysis | Argo Rollouts ([[01 - Why Progressive Delivery]]) | Built for traffic shifting, not pipelines |
| Recurring jobs | CronWorkflow ([[06 - WorkflowTemplates and CronWorkflows]]) | A schedule that creates Workflows |
| Several isolated teams on one cluster | One cluster-wide controller with per-namespace service accounts, or namespaced controllers with instance IDs | Instance IDs and namespaced mode separate controllers |

## Sources

- `argo-workflows` `README.md` at v4.1.7
- `argo-workflows` `docs/workflow-concepts.md`, `docs/architecture.md`, `docs/installation.md`, `docs/workflow-rbac.md`, `docs/service-accounts.md`, `docs/kubectl.md`, `docs/metrics.md`, `docs/initless-pod.md` at v4.1.7
- `argo-workflows` `docs/upgrading.md`, `docs/deprecations.md`, `docs/new-features.md` at v4.1.7
- `argo-workflows` `docs/cli/argo.md`, `docs/cli/argo_stop.md`, `docs/cli/argo_terminate.md` at v4.1.7
- `argo-workflows` `cmd/workflow-controller/main.go` at v4.1.7: flags, leader election, health and metrics ports
- `argo-workflows` `workflow/controller/controller.go` at v4.1.7: `NewWorkflowController`, `Run`, `processNextItem`, `addWorkflowInformerHandlers`, `reconciliationNeeded`, `enqueueWfFromPodLabel`, `workflowResyncPeriod`, `maxAllowedStackDepth`
- `argo-workflows` `workflow/controller/rate_limiters.go`, `workflow/controller/healthz.go` at v4.1.7
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `operate`, `setExecWorkflow`, `setStoredWfSpec`, `executeTemplate`, `initializeNode`, `markWorkflowPhase`, `persistUpdates`, `maxOperationTime`
- `argo-workflows` `workflow/controller/steps.go` at v4.1.7: `executeSteps` (node naming)
- `argo-workflows` `workflow/controller/pod/controller.go`, `workflow/controller/pod/significant.go` at v4.1.7
- `argo-workflows` `workflow/hydrator/hydrator.go`, `workflow/packer/packer.go` at v4.1.7
- `argo-workflows` `workflow/util/util.go` (`InstanceIDRequirement`, `TerminateWorkflow`, `StopWorkflow`), `workflow/util/pod_name.go` at v4.1.7
- `argo-workflows` `workflow/validate/validate.go` at v4.1.7: `validateTemplateType`
- `argo-workflows` `workflow/common/common.go`, `pkg/apis/workflow/register.go` at v4.1.7: labels, names, short names
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go`, `workflow_phase.go` at v4.1.7: `WorkflowSpec`, `WorkflowStatus`, `NodeStatus`, `Template.GetType`, `GetNodeType`, `NodeID`, `NodeID64`, `ShutdownStrategy`, CEL rules and limits
- `argo-workflows` `server/workflow/workflow_server.go` at v4.1.7: validation on create
- `argo-workflows` `manifests/base/workflow-controller/workflow-controller-deployment.yaml`, `manifests/cluster-install/kustomization.yaml`, `manifests/cluster-install-no-crds/workflow-controller-rbac/`, `manifests/base/crds/full/` at v4.1.7
- `argo-cd` `gitops-engine/pkg/health/health_argo.go` at v3.6.3: `getArgoWorkflowHealth`

## Key takeaways

- Argo Workflows runs graphs of containers to completion. Once a Workflow is complete, the controller stops reconciling it; it is a record, not a desired state.
- A Workflow is both program (`spec.templates`, `spec.entrypoint`) and execution record (`status.nodes`). Templates are functions with exactly one of ten types; steps and DAG templates call other templates.
- Every template execution is a node. Node names are call-tree paths (`wf[0].step`, `wf.task`), IDs are `<workflow>-<FNV-1a hash>`, and v2 pod names are `<workflow>-<template>-<hash>`.
- The entry node's phase becomes the workflow phase; `Failed` means a step failed, `Error` means something else went wrong.
- `stop` runs exit handlers, `terminate` does not, `suspend` only stops new nodes from starting.
- The controller is one leader-elected process with 32 workers by default, one worker per Workflow at a time, a fixed 10 s requeue delay, a 20-minute resync, and a 30 s budget per reconcile.
- Pods report outputs through `WorkflowTaskResult` objects, so the executor Role needs only `create` and `patch` on them.
- v4 ships full CRDs with CEL validation and item limits, removed the singular `schedule`, `mutex`, `semaphore` and `podPriority` fields, and removed the Python SDK.

## Common misconceptions

- **"A Workflow is like a Deployment: edit it and the controller converges."** A Workflow runs once. Editing a finished one does nothing; you submit a new one, or retry or resubmit it.
- **"There are nine template types."** The concepts page says nine; the code and validator have ten, including `data`.
- **"Each step is a Kubernetes Job."** Each pod-type step is a bare pod created and watched by the controller. HTTP and plugin templates run in a shared agent pod, and suspend, steps and DAG nodes have no pod at all.
- **"The workflow pods update the Workflow status."** They write `WorkflowTaskResult` objects; only the controller writes the Workflow.
- **"`Running` means pods are running."** It means a node has started; pods may still be `Pending`, and the Workflow may be suspended.
- **"Validation always happens at submit time."** The CLI and the Argo Server validate before creating, the v4 CRDs validate part of the schema at admission, and the controller validates once on the first reconcile. A `kubectl create` skips the first of these.
- **"More workers make one big Workflow faster."** A Workflow is only ever processed by one worker at a time; workers add throughput across Workflows.

## Self-check questions

1. Why does the controller stop processing a Workflow, and which two conditions make `reconciliationNeeded` return true?
2. A steps template `main` in Workflow `ci-abc12` has two groups: `build`, then `unit-test` and `lint` in parallel. Write the node names and types the controller creates, and say how the `lint` node's ID is computed.
3. The main DAG of a Workflow succeeds but its exit handler fails. What is the workflow phase?
4. What is the difference between `argo stop` and `argo terminate` in terms of `spec.shutdown` and `ShouldExecute`?
5. A Workflow created with `kubectl create` contains a template with both `container` and `script`. Where can it be rejected in v4.1.7 with the full CRDs, and with which message?
6. Why do 32 workflow workers not speed up a single Workflow with 1,000 parallel steps, and what does limit how quickly it progresses?
7. Which Kubernetes permissions does the workflow pod's service account need at minimum, and why so few?

> [!success]- Answers
> 1. Once `markWorkflowPhase` sets `workflows.argoproj.io/completed: "true"`, the informer filter drops the Workflow. `reconciliationNeeded` is true if that label is not `true`, or if the Workflow still has the artifact-GC finalizer.
> 2. `ci-abc12` (Steps), `ci-abc12[0]` (StepGroup), `ci-abc12[0].build` (Pod), `ci-abc12[1]` (StepGroup), `ci-abc12[1].unit-test` (Pod), `ci-abc12[1].lint` (Pod). The `lint` ID is `ci-abc12-` followed by the FNV-1a 32-bit hash of `ci-abc12[1].lint` (64-bit if that hash collides with another node's).
> 3. `Failed` if the exit node failed, `Error` if it errored: `operate` downgrades a succeeded workflow when `onExitNode.FailedOrError()`.
> 4. Stop sets `spec.shutdown: Stop`, and `ShouldExecute` returns true only for exit-handler nodes, so exit handlers run. Terminate sets `spec.shutdown: Terminate`, and `ShouldExecute` returns false for everything, so nothing new runs, not even exit handlers.
> 5. At admission by the API server, because the full CRD has the CEL rule "template must have at most one template type". If it got past admission (for example with minimal CRDs), the controller's first-reconcile validation fails it with "invalid spec: templates.<name> multiple template types specified...".
> 6. The key lock means one Workflow is processed by one worker at a time. Progress is limited by the per-reconcile work (the 30 s operation deadline), the requeue delay (`DEFAULT_REQUEUE_TIME`, 10 s), pod scheduling, and any parallelism settings.
> 7. `create` and `patch` on `workflowtaskresults` (v3.4 and later). Pods report outputs through their own `WorkflowTaskResult` object and the controller copies them into the Workflow, so pods never need access to the Workflow or to pods. Anything more is what the workflow's own steps need.

## Exercises

1. Read `operate` in `workflow/controller/operator.go` at v4.1.7 and list every place it returns early before calling `executeTemplate`. For each, say what the user would see in `status.phase` and `status.message`.
2. Read `addWorkflowInformerHandlers` and `processNextItem` and explain in your own words why a newly created Workflow is added with `AddAfter(key, initialDelay)` while an updated one is added with `AddRateLimited`.
3. Take a Workflow you know (or the Example) and draw its node tree with names, types, `boundaryID` and `children`. Then predict the `displayName` of each node from `initializeNode` and `stepsOrDagSeparator`.
4. Read `manifests/cluster-install-no-crds/workflow-controller-rbac/workflow-controller-clusterrole.yaml` and write a paragraph on what an attacker who controls the controller's service account could do. Compare it with the Argo CD application controller's ClusterRole ([[10 - Installation Flavours]]).
5. Design the controller ConfigMap settings (parallelism, namespace parallelism, workflow defaults with a TTL and pod GC) for a cluster shared by three teams, and justify each value.
6. Optional, on your own test cluster: create a Workflow with `kubectl create` that has an invalid `when` expression, and compare the result with `argo lint` and `argo submit` on the same file.

## What changed in your mental model?

Before: Argo Workflows is "CI in Kubernetes", a list of containers somebody runs. After: a Workflow is a live object that holds both a program of typed templates and an execution record of nodes. One leader-elected controller walks the call tree on every reconcile, idempotently, from the entrypoint down, creating pods for leaves that have not started and recording results as they arrive through task-result objects. It stops caring once the Workflow is complete. Its timing is shaped by a fixed requeue delay, a resync, and a per-reconcile time budget, and v4 adds a second line of validation in the API server itself.

## Can you explain this to a teammate?

A teammate asks why they should not just put their pipeline in an Argo CD Application with a few hook Jobs. In two minutes, explain run-to-completion versus continuous reconciliation, what `status.nodes` gives them that a Job does not, and where Argo CD hooks are still the right answer.

## Red-team this design

> The platform team installs Argo Workflows cluster-wide and lets every team submit Workflows with `kubectl create` from their CI system using a shared kubeconfig. Workflows run as the namespace `default` service account, which the teams have bound to `admin` "so steps can deploy". No `ttlStrategy` or `podGC` is set, to keep logs available. The controller runs two replicas with `LEADER_ELECTION_DISABLE=true` for availability. A nightly job generates one Workflow with 600 DAG tasks.

What can go wrong?

> [!success]- Discussion
> - **Two replicas without leader election:** both replicas reconcile the same Workflows, creating duplicate pods and fighting over status updates. Keep leader election on; the standby takes over after the 15 s lease.
> - **`kubectl create` from CI:** skips the CLI and Argo Server validation; mistakes surface only as `Failed` "invalid spec" after creation, or as admission errors. Lint in CI, or submit through the Argo Server with its own authentication and RBAC.
> - **`default` service account with `admin`:** every step of every Workflow in the namespace, including third-party images, can do anything in the namespace. Use a dedicated service account per workflow type with only what its steps need, plus the executor Role.
> - **Shared kubeconfig:** no per-team identity or audit; anyone can create pods anywhere the kubeconfig allows by wrapping them in Workflows.
> - **No TTL or pod GC:** completed Workflows and pods accumulate, inflating the informer caches and etcd. Archive Workflows to a database and set TTLs and pod GC; keep logs through log archiving.
> - **600 DAG tasks in one template:** the v4 full CRD caps DAG `tasks` at 200, so the API server rejects it. Split it into nested DAGs or loop over a parameter list ([[03 - Steps and DAGs]]).

## Common interview and system-design question

*"Design an in-cluster pipeline engine on Kubernetes. How would you model runs, record progress, and survive controller restarts?"* A strong answer models a run as a custom resource that contains both the program and the execution record, with the record as a map of nodes keyed by deterministic IDs derived from the call-tree path, so that a restarted controller can recompute what should exist and compare it with what does. It describes an idempotent reconcile that walks the tree from the entrypoint on every pass, creates pods only for leaves that have no node yet, and learns about pod completion from a pod informer plus a separate per-pod result object, so pods never need write access to the run. It covers leader election, a work queue with one worker per key, a fixed requeue delay and periodic resync, a time budget per reconcile, status compression or offload when the record grows, and the difference between stopping (cleanup runs) and terminating. Strong candidates point out that Argo Workflows does exactly this, and that a completed run is no longer reconciled.

## What to build next

Read [[02 - Template Types]], which takes each of the ten template types in turn and shows how the controller executes it. Then [[03 - Steps and DAGs]] for the two invocators that wire templates together.

**Next:** [[02 - Template Types]]
