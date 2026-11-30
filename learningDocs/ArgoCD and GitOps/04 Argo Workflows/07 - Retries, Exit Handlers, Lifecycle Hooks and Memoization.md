#argocd #workflows #manifests #troubleshooting

# Retries, exit handlers, lifecycle hooks and memoization

> [!abstract] What you will learn
> - How `retryStrategy` turns a node into a `Retry` node with numbered attempt children, and exactly when the controller starts another attempt.
> - The four retry policies, how `expression` combines with them, the `lastRetry` variables, back-off with `duration`, `factor`, `cap` and `maxDuration`, and retrying on a different host.
> - How automatic pod restarts (`failedPodRestart`) differ from `retryStrategy`, and when each one applies.
> - Exit handlers at workflow, step and task level: when they run, what they can see (`workflow.status`, `workflow.failures`), and how they change the final phase.
> - Lifecycle hooks: expression-triggered templates that run once, in parallel with the step or workflow they watch, and why they block completion.
> - Memoization: ConfigMap-backed caching of template outputs, the key format the code accepts, `maxAge`, cache garbage collection, and the RBAC it needs.
> - The order in which `executeTemplate` checks deadlines, locks, the cache and retries at v4.1.7, and how to debug each feature from node status, logs and metrics.

## The problem

Asha's CI workflow from [[01 - Workflow Concepts and Architecture]] works on a good day. On a bad day the integration tests hit a flaky test database and exit with code 75, a node is drained in the middle of a build, the Go module download step takes eight minutes even though `go.sum` has not changed for a week, and nobody hears about a failed nightly run until the morning stand-up. Re-running whole workflows by hand wastes time and compute, and it hides the difference between "the code is broken" and "the infrastructure blinked".

Argo Workflows has four features for this, all configured on templates or on the Workflow spec and all executed by the controller, not by the pods:

| Feature | Question it answers | Configured on |
|---|---|---|
| `retryStrategy` | "This attempt failed. Should I try again, when, and where?" | A template, or `spec.retryStrategy` for every template |
| Exit handler (`onExit`, `hooks.exit`) | "The workflow (or this step) has finished. What must run regardless of the outcome?" | The Workflow spec, a step, or a DAG task |
| Lifecycle hook (`hooks.<name>` with `expression`) | "Something has become true while running. What should run once, in parallel?" | The Workflow spec, a step, or a DAG task |
| `memoize` | "Have I computed this exact thing before? Then reuse its outputs." | A template |

This chapter explains each one from the documentation and then from the code at v4.1.7. Parameters, expressions and the variables they use are covered in [[04 - Parameters, Variables and Expressions]]; locks and parallelism, which interact with all four features, are in [[08 - Synchronization, Parallelism and Workflow Restrictions]].

## Retries

### The Retry node and its attempts

A template with a `retryStrategy` does not run directly. The controller first creates a node of type `Retry` with the step's own name, and every attempt becomes a child of it, named `<retry node name>(<attempt>)`, starting at `(0)`. `Template.GetNodeType` in `pkg/apis/workflow/v1alpha1/workflow_types.go` returns `Retry` whenever `RetryStrategy` is set, before it looks at the template type.

```mermaid
flowchart TD
    G["ci-x7k2p[1]<br/>StepGroup"] --> R["ci-x7k2p[1].integration-test<br/>Retry"]
    R --> A0["ci-x7k2p[1].integration-test(0)<br/>Pod, Failed, exit 75"]
    R --> A1["ci-x7k2p[1].integration-test(1)<br/>Pod, Error, pod deleted"]
    R --> A2["ci-x7k2p[1].integration-test(2)<br/>Pod, Succeeded"]
```

The Retry node is the node the rest of the workflow sees. Its phase stays `Running` while attempts are in progress, becomes `Succeeded` as soon as one attempt succeeds (it copies that attempt's outputs, so `steps.integration-test.outputs...` works), and otherwise takes the phase and message of the last attempt once the controller decides not to try again. Each attempt is a normal node with its own pod and its own pod name, which is why `{{pod.name}}` is only injected per attempt for retried templates (`executeTemplate` skips it for the Retry node itself).

The strategy can be set in two places. `woc.retryStrategy` in `workflow/controller/operator.go` returns the template's own `retryStrategy` if it has one, and otherwise `spec.retryStrategy`. That fallback applies to every template, including steps and DAG templates and the entrypoint. A workflow-level `retryStrategy` therefore wraps the whole entrypoint in a Retry node too, and a failure deep inside it can re-run an entire sub-graph. Set retries per leaf template unless that is really what you want.

### Fields

`RetryStrategy` in `workflow_types.go` has five fields:

| Field | Type | Meaning |
|---|---|---|
| `limit` | int or string | Maximum number of retries, not counting the first attempt: "the maximum number of total attempts will be `limit + 1`". Unset means no limit: the example `retry-container-to-completion.yaml` uses `retryStrategy: {}` for "infinite retries" |
| `retryPolicy` | `Always`, `OnFailure`, `OnError`, `OnTransientError` | Which kind of failure is retried. The v4 full CRD enforces the enum at admission |
| `expression` | expr expression | Extra condition evaluated after each failed attempt |
| `backoff` | `duration`, `factor`, `cap`, `maxDuration` | Delay between attempts and an overall time budget |
| `affinity.nodeAntiAffinity` | empty object | Schedule the next attempt away from hosts where earlier attempts failed |

### Policies and `expression`

The difference between `Failed` and `Error` from [[01 - Workflow Concepts and Architecture]] is what the policies select on:

| Policy | Retries a `Failed` attempt | Retries an `Error` attempt | Docs wording |
|---|---|---|---|
| `OnFailure` (default without `expression`) | Yes | No | "steps whose main container is marked as failed in Kubernetes" |
| `OnError` | No | Yes | "Argo controller errors, or whose init or wait containers fail" |
| `Always` (default with `expression`) | Yes | Yes | "Retry all failed steps" |
| `OnTransientError` | Only if the message looks transient | Only if the message looks transient | "errors defined as transient, or errors matching the `TRANSIENT_ERROR_PATTERN` environment variable" |

`RetryStrategy.RetryPolicyActual` encodes the defaults. An explicit policy wins. With no policy and no expression the policy is `OnFailure`. With an expression and no policy it is `Always`, "so the expression is all that controls the retry for 'least surprise'" (the source comment). The retries page says this changed in v3.5; before that an expression without a policy was combined with `OnFailure`.

The `expression` is ANDed with the policy: both must allow a retry. It is evaluated by expr (the expression language from [[04 - Parameters, Variables and Expressions]]) with these variables, all strings:

| Variable | Value |
|---|---|
| `lastRetry.exitCode` | Exit code of the last attempt, or `"-1"` if there is none (for example the pod never ran) |
| `lastRetry.status` | Phase of the last attempt: `Failed` or `Error` |
| `lastRetry.duration` | Duration of the last attempt in seconds |
| `lastRetry.message` | The last attempt's message, for example a pod eviction reason |
| `retries` | Number of retries so far (attempts minus one) |

Because they are strings, compare numbers with `asInt(lastRetry.exitCode) == 75` rather than `lastRetry.exitCode == 75`. The same names are also available inside the template being retried (`{{retries}}`, `{{lastRetry.exitCode}}`), substituted per attempt; on the first attempt `lastRetry.exitCode` and `lastRetry.duration` are `"0"` and the others are empty (`executeTemplate`).

`OnTransientError` deserves a closer look. `processNodeRetries` wraps the last attempt's message text in an error and passes it to `IsTransientErr` in `util/errors/errors.go`. Against a plain message string only the text-matching checks can fire: known network failure strings ("connection reset by peer", "i/o timeout", "connection refused", "TLS handshake timeout" and others), etcd's "leader changed" and "request timed out", and the `TRANSIENT_ERROR_PATTERN` regular expression if the controller has that environment variable. A non-zero exit code from your own program is not transient by this definition. Use `expression` on `lastRetry.exitCode` or `lastRetry.message` for application-level rules.

### Back-off and time limits

`backoff.duration` and `cap` are strings: a bare number is seconds, or use a Go-style duration such as `"2m"` (`ParseStringToDuration`). After attempt *n* fails (counting from 1), the controller waits

`duration × factor^(n−1)`, limited to `cap`

measured from the moment the last attempt finished. The first retry therefore waits exactly `duration`. While waiting, the Retry node's message is "Backoff for 20 seconds" (humanized) and the workflow is requeued after the wait.

`maxDuration` is an overall budget for the Retry node, measured from the start of the first attempt. The controller fails the node with "Max duration limit exceeded" once it has passed, fails it early with "Backoff would exceed max duration limit" if the next wait would end after it, and passes the deadline to the next attempt's pod so that the pod's `activeDeadlineSeconds` cannot run past it (`opts.executionDeadline`, used in `workflowpod.go`).

> [!warning] Back-off needs a `limit`
> The wait in `processNodeRetries` only happens when `limit` is set: the condition is `time.Now().Before(waitingDeadline) && retryStrategy.Limit != nil && ...`. A `retryStrategy` with `backoff` and no `limit` retries immediately and forever. Always set `limit` when you set `backoff`.

Two more things end a retry loop regardless of the strategy: a workflow shutdown (`argo stop` or `argo terminate`), which marks the Retry node with "Stopped with strategy 'Stop'", and the workflow's own `activeDeadlineSeconds`, which marks it "retry exceeded workflow deadline ...".

### Retrying on a different host

`affinity: {nodeAntiAffinity: {}}` makes every new attempt avoid the Kubernetes nodes on which earlier attempts of the same Retry node failed or errored. `RetryOnDifferentHost` in `workflow/controller/retry_tweak.go` collects their `hostNodeName`s (`GetFailHosts` in `workflow/util/retry/retry.go`) and adds a *required* node-affinity term `kubernetes.io/hostname NotIn [...]` to the pod. The label key can be changed with the controller environment variable `RETRY_HOST_NAME_LABEL_KEY`. The type comment calls `RetryNodeAntiAffinity` "a placeholder for future expansion, only empty nodeAntiAffinity is allowed".

Because the term is required, not preferred, a small node pool can run out of eligible nodes: once attempts have failed on every node that matches the pod's other constraints, the next attempt stays `Pending`.

### Automatic pod restarts are a different mechanism

v4.1.7 also has a controller-wide feature that recreates pods which failed before your code started. The pod-restarts page describes it, and `shouldAutoRestartPod` in `operator.go` and `analyzePodForRestart` in `workflow/controller/pod_restart.go` implement it. A pod qualifies only when all of these hold: the pod phase is `Failed`, the main container never entered `Running`, the pod's reason is one of `Evicted`, `NodeShutdown`, `NodeAffinity` or `UnexpectedAdmissionError`, and the node's `failedPodRestarts` counter is below `maxRestarts`.

```yaml
# not-validated: fragment of the workflow-controller-configmap data section
failedPodRestart: |
  enabled: true
  maxRestarts: 3
```

It is off by default (`enabled` defaults to `false`; `GetMaxRestarts` returns 3 when unset). The page's comparison is the right summary: restarts handle "infrastructure failures before container starts" with a counter `failedPodRestarts`, `retryStrategy` handles "application failures after container runs" with the attempt count. Because a restart only happens to a pod that provably never started, it is safe even for steps that are not idempotent, which `retryStrategy` is not.

### Retrying a finished workflow

`retryStrategy` acts while a workflow runs. For a workflow that has already failed, the CLI offers two commands (`docs/cli/argo_retry.md`, `docs/cli/argo_resubmit.md`):

- `argo retry` reruns "all failed steps" in "the same Workflow object"; `--restart-successful --node-field-selector ...` also resets selected succeeded nodes.
- `argo resubmit` creates a new Workflow from the old spec. With `--memoized`, `FormulateResubmitWorkflow` in `workflow/util/util.go` keeps succeeded nodes and their outputs, and refuses with "workflow must be Failed/Error to resubmit in memoized mode" otherwise. This reuses nodes of one earlier run; it has nothing to do with the `memoize` cache described below.

## Exit handlers

An exit handler is a template that runs after something has finished, whatever the outcome. The `onExit` field comment says it "is invoked at the end of the workflow, irrespective of the success, failure, or error of the primary workflow". Typical uses from `examples/exit-handlers.yaml`: notifications, posting a pass/fail status to a webhook, cleaning up, or submitting another workflow.

### Where it can be set

| Level | Syntax | Node name | Runs when |
|---|---|---|---|
| Workflow | `spec.onExit: <template>` or `spec.hooks.exit` | `<workflow>.onExit` | The entry node is fulfilled and all workflow-level lifecycle hooks have finished |
| Step | `hooks.exit` on the step (`onExit` on a step is deprecated) | `<step node>.onExit` | The step's node has completed |
| DAG task | `hooks.exit` on the task (`onExit` on a task is deprecated) | `<task node>.onExit` | The task's node has completed |

If a Workflow sets both `spec.onExit` and `spec.hooks.exit`, `WorkflowSpec.GetExitHook` uses `onExit`. The same rule applies to steps and tasks.

### What an exit handler can see

From the variables page, the exit handler scope adds:

- `workflow.status`: one of `Succeeded`, `Failed`, `Error`. `operate` derives it from the entry node's phase (`Skipped` and `Omitted` become `Succeeded`).
- `workflow.failures`: a JSON list of the nodes that failed or errored, each with `displayName`, `message`, `templateName`, `phase`, `podName` and `finishedAt`. `operate` builds it from every `Failed` or `Error` node and quotes it with `strconv.Quote` "so that the escaped quotes are not removed during parameter substitution".

A step- or task-level exit handler can also receive the outputs of the step it is attached to through its `arguments`, for example `{{steps.build.outputs.parameters.digest}}` (`examples/exit-handler-with-param.yaml`). `runOnExitNode` in `workflow/controller/exit_handler.go` resolves those arguments against the step's outputs, using the last attempt's outputs if the step was retried.

### What it changes

A workflow-level exit handler can only make the result worse, never better. If the main graph succeeded and the exit node `Failed`, the workflow is marked `Failed` with the exit node's message; if the exit node errored, the workflow becomes `Error`. If the main graph failed, the workflow stays `Failed` whatever the exit handler does.

Exit handlers still run when the workflow's `activeDeadlineSeconds` has passed: `createWorkflowPod` ignores the workflow deadline for exit-handler pods ("ignore the workflow deadline for exit handler so they still run if the deadline has passed") and labels them `workflows.argoproj.io/on-exit: "true"`. They run after `argo stop` but not after `argo terminate`, because `ShutdownStrategy.ShouldExecute` returns true only for exit-handler nodes under `Stop` and false for everything under `Terminate` ([[01 - Workflow Concepts and Architecture]]).

> [!warning] An `expression` on the workflow-level exit hook is not evaluated
> For step and task exit hooks, `runOnExitNode` evaluates `hooks.exit.expression` if one is set. For the workflow-level exit hook, `operate` calls `executeTemplate` directly with the hook's template and arguments and never looks at its `expression`. Put the condition inside the exit-handler template instead, as `examples/exit-handlers.yaml` does with `when: "{{workflow.status}} != Succeeded"`.

## Lifecycle hooks

The lifecycle-hook page (v3.3 and later) describes a `LifecycleHook` as something that "triggers an action based on a conditional expression or on completion of a step or template", and that "executes during execution time and executes once. It will execute in parallel to its step or template once the expression is satisfied." It also gives the most useful one-line definition: "a `LifecycleHook` functions like an exit handler with a conditional expression".

`hooks` is a map from a hook name to a `LifecycleHook` with `template` or `templateRef`, `arguments` and `expression`. The name is free text with one exception: a hook named `exit` is the exit handler. Every other hook needs an `expression`; `validateHooks` in `workflow/validate/validate.go` rejects one without ("Expression required"), and the controller does the same at runtime.

| Level | Expression typically uses | Node name |
|---|---|---|
| Workflow (`spec.hooks`) | `workflow.status`, which is `Running` while the entry node runs (the phase map in `operate`), workflow parameters | `<workflow>.hooks.<name>` |
| Step or DAG task (`hooks` on the step or task) | `steps.<name>.status` or `tasks.<name>.status` of the step or task itself, plus earlier outputs | `<step node>.hooks.<name>` |

Write `steps["integration-test"].status` with brackets when the name contains a hyphen; the template-level example notes that "Expr will not support `-` on variable name".

Three behaviours from `workflow/controller/hooks.go` matter in practice:

- **Once, then sticky.** On each reconcile the hook's expression is evaluated, and the template is executed if the expression is true *or a hook node already exists*. Once triggered, the hook runs to completion even if the expression becomes false again, and it is never started a second time.
- **Hooks block their parent.** `executeTmplLifeCycleHook` returns "not completed" while any triggered hook node is unfulfilled, and the steps and DAG executors return early in that case. At workflow level, `operate` does not run the exit handler or finish the workflow until all triggered workflow-level hooks are fulfilled. A slow notification hook delays the workflow.
- **No outputs of the hooked step.** The page lists `outputs` as unsupported, because the hook runs while the step is still executing. Use an exit handler when you need them.

Workflow-level hooks that are HTTP templates are reconciled through the agent immediately (`executeWfLifeCycleHook` calls `taskSetReconciliation`), which is why the documented notification use case pairs `hooks.running` with an `http` template ([[02 - Template Types]]).

## Memoization

Memoization caches the outputs of a template under a key, so a later execution with the same key can be marked `Succeeded` with the cached outputs without creating a pod. The memoization page (v2.10 and later) says it was designed for "pure" steps, "where the purpose of running the step is to calculate some outputs based upon the step's inputs, and only the inputs", and that since v3.5 "all steps can be memoized, whether or not they have outputs".

### Configuration

```yaml
# not-validated: template fragment
memoize:
  key: "deps-{{inputs.parameters.lock-hash}}"
  maxAge: "168h"
  cache:
    configMap:
      name: go-deps-cache
```

| Field | Meaning |
|---|---|
| `key` | The cache key, usually built from inputs. After substitution it must match `^[a-zA-Z0-9][-a-zA-Z0-9]*$` (`cacheKeyRegex` in `workflow/controller/cache/cache.go`), otherwise the node errors with "invalid cache key: ..." |
| `cache.configMap.name` | The ConfigMap that stores entries; one data key per cache key. The controller creates it if it does not exist |
| `maxAge` | Entries older than this are ignored. Parsed with Go's `time.ParseDuration`, so `"180s"` and `"24h"` work and `"7d"` errors with "invalid maxAge" |

> [!warning] Two traps in these fields
> The key regex is stricter than what ConfigMap data keys allow: no dots, underscores, slashes or spaces. The memoization page's own example uses `key: "{{inputs.parameters.message}}"`, which fails as soon as the message contains a space. Build keys from hashes or sanitised identifiers.
>
> The page calls `maxAge` optional, but the v4.1.7 full CRD lists `cache`, `key` and `maxAge` as required on `memoize`. With full CRDs installed, always write `maxAge`. An empty string is accepted and means no age limit, because the controller only checks the age when `MaxAge != ""`.

### How an entry is stored

Each data key holds a JSON `Entry`: the `nodeID` that produced it, its `outputs`, `creationTimestamp` and `lastHitTimestamp`. The ConfigMap must carry the label `workflows.argoproj.io/configmap-type: Cache`; the controller sets it when it creates the ConfigMap and refuses to use an existing ConfigMap without it ("memoization configmap doesn't have workflows.argoproj.io/configmap-type label, refusing to use it"). The docs give the reason: "This prevents accidental access to other important config-maps in the system."

Outputs are saved only when the node `Succeeded`. For pod nodes this happens in `podReconciliation`; for steps and DAG nodes in the steps and DAG executors. If the save fails, the node is set to `Error` with the save error, so a cache problem fails an otherwise successful step. A cache hit also writes: `load` updates `lastHitTimestamp` on every hit, so reading the cache needs `update` on the ConfigMap.

The memoization page says the cache needs `create` and `update` on `configmaps` added to the controller's role: `argo-cluster-role` for a cluster install, `argo-role` for a namespace install. The shipped roles only grant `get`, `list` and `watch` on ConfigMaps. ConfigMaps are limited to 1 MiB, and the FAQ lists "Too long: must have at most 1048576 characters" with three fixes: delete or switch the cache, reduce the output size, or split keys across several caches.

Because entries are plain ConfigMap data, anyone who can update the ConfigMap can rewrite cached outputs, and every later run that hits that key consumes them as if a step had produced them. The docs present this as a convenience ("you can easily manipulate cache entries manually through `kubectl`"); treat write access to a cache ConfigMap like write access to the step's outputs.

### Garbage collection

Cache GC is off by default. Two controller environment variables control it (`docs/environment-variables.md`, `workflow/controller/controller.go`, `cache_gc.go`):

| Variable | Default | Effect |
|---|---|---|
| `CACHE_GC_PERIOD` | `0s` (disabled) | How often to scan all ConfigMaps labelled as caches |
| `CACHE_GC_AFTER_NOT_HIT_DURATION` | `30s` | Entries whose `lastHitTimestamp` is older than this are deleted; a ConfigMap left empty is deleted |

The 30-second default is aggressive. If you enable GC by setting only `CACHE_GC_PERIOD`, almost every entry is deleted on the next scan. Set `CACHE_GC_AFTER_NOT_HIT_DURATION` to something close to your `maxAge` at the same time.

### Memoization with locks and retries

The cache is checked after synchronization locks are acquired ([[08 - Synchronization, Parallelism and Workflow Restrictions]]) and before a Retry node is created. A node that waited for a mutex checks the cache again once it gets the lock ("Node is using mutex with memoize. Cache is hit."). That is how to avoid two concurrent runs computing the same entry: put a mutex on the memoized template, and the second run waits, then finds the first run's entry. Without a lock both runs miss the cache and both compute and save.

## Example

Asha's CI workflow with all four features. The dependency download is memoized on the hash of `go.sum`, the integration tests retry on the flaky database's exit code 75 or on any `Error`, a running hook sets a "pending" commit status, a step-level exit hook always collects test logs, and the workflow exit handler reports the result with the list of failures.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: ci-
  namespace: pipelines
spec:
  entrypoint: main
  serviceAccountName: ci-runner
  activeDeadlineSeconds: 3600
  arguments:
    parameters:
      - name: revision
        value: main
      - name: lock-hash
        value: 3f2a9c0d41b7e865
  hooks:
    exit:
      template: report
    running:
      expression: workflow.status == "Running"
      template: commit-status
      arguments:
        parameters:
          - name: state
            value: pending
  templates:
    - name: main
      steps:
        - - name: deps
            template: download-deps
            arguments:
              parameters:
                - name: lock-hash
                  value: "{{workflow.parameters.lock-hash}}"
        - - name: integration-test
            template: integration-test
            hooks:
              exit:
                template: collect-logs
                arguments:
                  parameters:
                    - name: result
                      value: "{{steps.integration-test.status}}"
              slow-start:
                expression: steps["integration-test"].status == "Running"
                template: commit-status
                arguments:
                  parameters:
                    - name: state
                      value: testing

    - name: download-deps
      inputs:
        parameters:
          - name: lock-hash
      synchronization:
        mutexes:
          - name: go-deps-{{inputs.parameters.lock-hash}}
      memoize:
        key: "deps-{{inputs.parameters.lock-hash}}"
        maxAge: "168h"
        cache:
          configMap:
            name: go-deps-cache
      container:
        image: registry.example.com/build/golang:1.25
        command: [sh, -c]
        args: ["go mod download && go env GOMODCACHE > /tmp/modcache-path"]
      outputs:
        parameters:
          - name: modcache-path
            valueFrom:
              path: /tmp/modcache-path

    - name: integration-test
      retryStrategy:
        limit: "3"
        expression: lastRetry.status == "Error" || asInt(lastRetry.exitCode) == 75
        backoff:
          duration: "20s"
          factor: "2"
          cap: "2m"
          maxDuration: "15m"
        affinity:
          nodeAntiAffinity: {}
      container:
        image: registry.example.com/build/golang:1.25
        command: [sh, -c]
        args: ["echo attempt {{retries}} && go test -tags integration ./..."]
        resources:
          requests:
            cpu: "1"
            memory: 1Gi

    - name: collect-logs
      inputs:
        parameters:
          - name: result
      container:
        image: registry.example.com/build/tools:1.4
        command: [sh, -c]
        args: ["echo integration tests finished as \"$RESULT\""]
        env:
          - name: RESULT
            value: "{{inputs.parameters.result}}"

    - name: commit-status
      inputs:
        parameters:
          - name: state
      container:
        image: registry.example.com/build/tools:1.4
        command: [sh, -c]
        args: ["post-commit-status --repo git.example.com/asha/guestbook --sha \"$SHA\" --state \"$STATE\""]
        env:
          - name: SHA
            value: "{{workflow.parameters.revision}}"
          - name: STATE
            value: "{{inputs.parameters.state}}"

    - name: report
      container:
        image: registry.example.com/build/tools:1.4
        command: [sh, -c]
        args: ["notify --channel ci --text \"$WF_NAME finished: $WF_STATUS\" --failures \"$WF_FAILURES\""]
        env:
          - name: WF_NAME
            value: "{{workflow.name}}"
          - name: WF_STATUS
            value: "{{workflow.status}}"
          - name: WF_FAILURES
            value: "{{workflow.failures}}"
```

Things to notice:

- The retry expression with no `retryPolicy` means the effective policy is `Always`, so the expression alone decides: retry on `Error` (the pod was deleted or the executor failed), or on exit code 75, and fail at once on any other test failure. Waits are 20 s, 40 s, 80 s, all inside the 15-minute `maxDuration`.
- `lock-hash` is hex, so `deps-<hash>` matches the cache key regex. The mutex makes a second concurrent CI run wait for the first and then hit its entry.
- Values that come from parameters, step status and `workflow.failures` are passed to the shell through environment variables, not pasted into the command line, so a failure message containing quotes or `$(...)` cannot break or hijack the command ([[04 - Parameters, Variables and Expressions]]).
- `report` cannot turn a failed run into a success. If `report` itself fails after a successful run, the workflow becomes `Failed`.

> [!info] Built from
> `argo-workflows` `docs/retries.md`, `docs/lifecyclehook.md`, `docs/memoization.md`, `docs/variables.md` and `examples/retry-backoff.yaml`, `examples/life-cycle-hooks-tmpl-level.yaml`, `examples/exit-handlers.yaml`, `examples/exit-handler-with-param.yaml` at v4.1.7, checked against the `Workflow` full CRD at v4.1.7. The `post-commit-status` and `notify` commands stand in for whatever your tools image provides.

## Under the hood

The order matters, because it decides which feature wins when several apply to one node. This is the path through the controller at v4.1.7 for one template execution, then for the end of the workflow.

```mermaid
sequenceDiagram
    participant ET as executeTemplate
    participant SM as syncManager
    participant MC as ConfigMap cache
    participant PR as processNodeRetries
    participant POD as createWorkflowPod
    participant REC as podReconciliation
    ET->>ET: resolve template, merge defaults, substitute args
    ET->>ET: node already fulfilled? return
    ET->>ET: 30 s operation deadline, template timeouts, parallelism
    ET->>SM: TryAcquire locks
    ET->>MC: Load(key) if new node or lock just acquired
    MC-->>ET: hit: node Succeeded with cached outputs
    ET->>PR: Retry node: decide on another attempt
    PR-->>ET: wait for back-off, stop, or continue
    ET->>POD: attempt node name(n), retries and lastRetry substituted
    POD->>POD: anti-affinity for failed hosts, deadline from maxDuration
    REC->>MC: Save(key) when the node Succeeded
```

**1. Resolution and early exits** (`executeTemplate` in `workflow/controller/operator.go`). The template is resolved and `templateDefaults` merged. `{{pod.name}}` is injected only if the template is a pod type without a retry strategy. If the node already exists and is fulfilled, `handleNodeFulfilled` returns it and any lock is released. The 30 s per-reconcile budget, the template's `timeout` and `pendingTimeout`, and parallelism limits are checked next.

**2. Synchronization.** If the template has `synchronization`, `syncManager.TryAcquire` is called. A node that cannot get the lock is created `Pending` with the waiting message and the function returns ([[08 - Synchronization, Parallelism and Workflow Restrictions]]).

**3. Memoization load.** If the template has `memoize` and the node is new (or has just acquired its lock), `cacheFactory.GetCache(ConfigMapCache, name)` returns the cache and `Load` reads the entry. `load` validates the key against `cacheKeyRegex`, gets the ConfigMap, checks its label, decodes the entry, updates `lastHitTimestamp` and writes the ConfigMap back. Transient API errors and conflicts are retried with back-off (5 steps from 1 s, capped at 30 s). With `maxAge` set, `GetOutputsWithMaxAge` treats an entry older than `maxAge` as a miss. A hit creates the node already `Succeeded` with the cached outputs and a `memoizationStatus` of `{hit: true, key, cacheName}` (`initializeCacheHitNode`); a miss creates it with `hit: false`. The second `handleNodeFulfilled` check then returns the hit node without running anything.

**4. The Retry node** (`executeTemplate`, then `processNodeRetries`). If `woc.retryStrategy(processedTmpl)` is not nil, a `Retry` node is created on first sight, the node flag `Retried` is set, and `processNodeRetries` decides, in this order:
- not fulfilled yet and no attempts, or the last attempt still running: continue (daemoned attempts propagate their phase);
- last attempt succeeded: copy its outputs and mark the Retry node `Succeeded`;
- workflow shutting down or past its deadline: mark the node with the last attempt's phase;
- back-off: check `maxDuration` from the first attempt's `startedAt`, compute `duration × factor^(attempts−1)`, apply `cap`, and if the deadline is in the future (and `limit` is set) requeue and return "Backoff for ...". Otherwise set `opts.executionDeadline` to the `maxDuration` deadline;
- policy: compute `retryOnFailed` and `retryOnError` from `RetryPolicyActual` (for `OnTransientError`, from `IsTransientErr` on the message) and stop with the last attempt's phase if this failure type is not retried ("Node not set to be retried");
- limit: stop with "No more retries left" if the number of attempts exceeds `limit`;
- expression: evaluate it with `buildRetryStrategyLocalScope` and stop with "retryStrategy.expression evaluated to false" if false;
- otherwise log "child nodes failed, trying again" and continue.

Back in `executeTemplate`, if the last attempt is unfinished it is reused, otherwise a new attempt name `fmt.Sprintf("%s(%d)", retryNodeName, retryNum)` is chosen, `pod.name`, `retries` and the four `lastRetry.*` values are substituted into the template, the attempt is linked as a child, and the template type is dispatched as usual.

**5. Pod creation** (`createWorkflowPod` in `workflow/controller/workflowpod.go`). For a retried pod the builder finds the Retry node (`FindRetryNodeByName`, which strips the `(n)` suffix) and calls `applyRetryOnDifferentHost`, which adds the `NotIn` hostname term built from `GetFailHosts`. The pod's `activeDeadlineSeconds` is the smaller of the template's and the workflow's remaining deadline, further limited by `executionDeadline` from `maxDuration`. Exit-handler pods skip the workflow deadline and get the `on-exit` label.

**6. Pod results and the cache save** (`podReconciliation`). When `assessNodeStatus` reports a new state for a pod node that has a `memoizationStatus` and `Succeeded`, the controller calls `Save(key, nodeID, outputs)`. `save` creates the ConfigMap if needed, sets the cache label, writes the entry with fresh timestamps, and updates the ConfigMap. A save error turns the node into `Error`. In the same pass, a pod that failed before its main container started can be restarted by `shouldAutoRestartPod` if `failedPodRestart` is enabled, incrementing `failedPodRestarts` and resetting the node to `Pending`.

**7. Step and task hooks** (`executeSteps` in `steps.go`, `executeDAG` in `dag.go`). For each child of a step group, the controller sets `steps.<name>.status` in the scope, runs `executeTmplLifeCycleHook` for the step's non-exit hooks, and returns early if any triggered hook is unfinished. When the child has completed, `runOnExitNode` evaluates the exit hook's `expression` (if any), resolves its arguments against the child's outputs, executes `<child>.onExit` with `onExitTemplate: true` and the `Hooked` flag, and keeps the group open until it is fulfilled.

**8. End of the workflow** (`operate`). After the entry template returns, `operate` maps the entry node's phase to `workflow.status`, collects `workflow.failures` from all `Failed` and `Error` nodes, and runs `executeWfLifeCycleHook`: for each non-exit hook it evaluates the expression against the global scope and executes `<workflow>.hooks.<name>` if true or already started. It returns early until all triggered hooks are fulfilled and the entry node is fulfilled. Then, if the spec has an exit hook and shutdown allows it (or the exit node already exists), it executes `<workflow>.onExit` and waits for it. Finally it marks the workflow: success is downgraded to `Failed` or `Error` if the exit node failed or errored.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A step retries forever with no delay | `backoff` set without `limit`, or `retryStrategy: {}` | Set `limit`; back-off only waits when `limit` is set |
| A failed test is not retried | Default policy `OnFailure` with an `Error` attempt, or `OnError` with a `Failed` attempt; or an `expression` that is false | Check `lastRetry.status` in the message; choose the policy or expression deliberately |
| `OnTransientError` never retries an application error | Only message text matching the built-in network and etcd strings or `TRANSIENT_ERROR_PATTERN` counts as transient | Use `expression` on `lastRetry.exitCode` or `lastRetry.message`, or set `TRANSIENT_ERROR_PATTERN` on the controller |
| Expression error or never true when comparing exit codes | `lastRetry.*` values are strings | `asInt(lastRetry.exitCode) == 75` |
| A whole sub-graph re-runs after one failure | `spec.retryStrategy` applies to steps and DAG templates too | Move the strategy to leaf templates |
| Retry attempt stuck `Pending` | `nodeAntiAffinity` excluded every eligible node | Drop the affinity, or ensure enough nodes; the term is required, not preferred |
| Retry node message "Max duration limit exceeded" or "Backoff would exceed max duration limit" | `maxDuration` budget used up | Raise `maxDuration`, lower `duration` or `factor`, or set `cap` |
| Evicted pods fail the workflow although they never started | `failedPodRestart` is disabled by default | Enable it in the controller ConfigMap, or add a `retryStrategy` with `OnError` |
| Exit handler did not run | `argo terminate` was used, or the exit template failed validation | Use `argo stop`; lint the exit template |
| Workflow `Failed` although every main step succeeded | The workflow-level exit handler failed | Make the exit handler robust; it can only downgrade the result |
| Exit handler runs on success although `hooks.exit.expression` says failure only | Workflow-level exit hook expressions are ignored | Put a `when` inside the exit-handler template |
| Workflow stays `Running` after the main graph finished | A triggered lifecycle hook is still running (hooks block completion) | Make hooks short; give them `activeDeadlineSeconds` or `timeout` |
| Hook rejected with "Expression required" | A non-`exit` hook without `expression` | Add an expression, or name it `exit` if it is meant as an exit handler |
| Node `Error` "invalid cache key: ..." | Key after substitution has characters outside `[-a-zA-Z0-9]` or starts with `-` | Build keys from hashes or sanitised values |
| Node `Error` "invalid maxAge" | Not a Go duration (for example `7d`) | Use hours: `168h` |
| `kubectl apply` rejects `memoize` without `maxAge` | v4 full CRD requires `maxAge` | Add `maxAge: ""` for no limit, or a real duration |
| Node `Error` "error creating cache entry: ... forbidden" | Controller role lacks `create` and `update` on `configmaps` | Add them as the memoization page describes |
| Node `Error` "memoization configmap doesn't have ... label, refusing to use it" | The cache name collides with an existing unlabelled ConfigMap | Use another cache name |
| Node `Error` "Too long: must have at most 1048576 characters" | Cache ConfigMap over 1 MiB | Smaller outputs, more cache names, or delete the cache |
| Cache never hits after enabling GC | `CACHE_GC_AFTER_NOT_HIT_DURATION` is 30 s by default | Raise it together with `CACHE_GC_PERIOD` |
| Two concurrent runs both compute the same memoized step | No lock: both miss the cache | Add a mutex on the memoized template |

## Debugging

- **Read the Retry node.** `argo get -n pipelines @latest` shows the Retry node with its attempts `(0)`, `(1)`, ...; each attempt's message is the failure, and the Retry node's message says why retrying stopped ("No more retries left", "retryStrategy.expression evaluated to false", "Backoff for ...", "Max duration limit exceeded"). Raw: `kubectl -n pipelines get wf <name> -o jsonpath='{range .status.nodes.*}{.displayName}{"\t"}{.type}{"\t"}{.phase}{"\t"}{.message}{"\n"}{end}'`.
- **Controller log lines for retries** (`processNodeRetries`): "Retry Policy" with fields `policy`, `onFailed`, `onError`; "Node not set to be retried"; "Node cannot be retried, marking it failed"; "No more retries left. Failing..."; "child nodes failed, trying again" with `count`; "Max duration limit exceeded. Failing..."; "Backoff would exceed max duration limit. Failing..."; "node has maxDuration set, setting executionDeadline". With `OnTransientError`, `IsTransientErr` logs "Transient error" or "Non-transient error".
- **Pod restarts.** `kubectl -n pipelines get wf <name> -o jsonpath='{.status.nodes[*].failedPodRestarts}'` (from the pod-restarts page); log lines "Pod restart check: analyzing pod status", "Pod restart check: pod does not qualify for restart", "Pod has exceeded max auto-restart attempts"; metric `argo_workflows_pod_restarts_total{reason,condition,namespace}`.
- **Hooks and exit handlers.** Look for nodes named `.hooks.<name>` and `.onExit` in the tree. Log lines: "Running OnExit handler", "Running hooks" (step and task level, with `lifeCycleHook` and `hookName`), "Running workflow level hooks". Exit-handler pods carry the label `workflows.argoproj.io/on-exit=true`: `kubectl -n pipelines get pods -l workflows.argoproj.io/on-exit=true`.
- **Check `workflow.failures` content.** Print it in the exit handler (through an environment variable) and parse it with `jq`, as `examples/exit-handlers.yaml` suggests.
- **Memoization status.** Each memoized node has `memoizationStatus` with `hit`, `key` and `cacheName`: `kubectl -n pipelines get wf <name> -o jsonpath='{range .status.nodes.*}{.displayName}{"\t"}{.memoizationStatus}{"\n"}{end}'`.
- **Cache contents.** Find cache ConfigMaps by label: `kubectl get cm -A -l workflows.argoproj.io/configmap-type=Cache`, then inspect one key's entry with `-o jsonpath='{.data.deps-3f2a9c0d41b7e865}'`. Deleting the data key invalidates that entry.
- **Cache log lines** (`configmap_cache.go`, `operator.go`): "config map cache loaded", "config map cache miss: config map does not exist", "config map cache miss: entry does not exist", "Saving ConfigMap cache entry", "Failed to save node outputs to cache". At start-up the controller logs "Memoization caches will be garbage-collected if they have not been hit after" with the duration, and, if GC is enabled, "GC for memoization caches will be performed every"; GC deletions log "Deleting entry in ConfigMap since it's not been hit".
- **Lint first.** `argo lint` catches hooks without expressions and invalid retry policies before submission.

## When to use which mechanism

| Situation | Use | Why not the others |
|---|---|---|
| A step occasionally fails for reasons outside your code (flaky dependency, preempted node after start) | `retryStrategy` on that template, with `limit`, back-off and an `expression` | Pod restarts only cover pods that never started |
| Pods evicted or rejected before the container ran | `failedPodRestart` in the controller ConfigMap | Safe for non-idempotent steps; no per-template config |
| A step must not run twice (charges a card, sends an email) | No `retryStrategy`; `failedPodRestart` only | A retry re-executes the side effect |
| Cleanup or notification whatever the outcome | Exit handler (`onExit` or `hooks.exit`) | Hooks need an expression and run during execution |
| Act once while something is happening (mark a commit pending, page on a long-running step) | Lifecycle hook with an expression | An exit handler only runs at the end |
| A step needs the outputs of the step it reacts to | Step- or task-level exit hook with `arguments` | Hooks cannot read the hooked step's outputs |
| An expensive pure computation repeated with the same inputs | `memoize`, plus a mutex if runs overlap | Work avoidance (`docs/work-avoidance.md`) when you want to decide yourself or keep results outside ConfigMaps |
| Large outputs or results shared across clusters | Artifacts with a deterministic key and a check step ([[05 - Artifacts and Artifact Repositories]]) | ConfigMap caches are limited to 1 MiB |
| Re-run only the failed part of a finished workflow | `argo retry`, or `argo resubmit --memoized` | `retryStrategy` only acts while the workflow runs |

## Sources

- `argo-workflows` `docs/retries.md`, `docs/pod-restarts.md`, `docs/lifecyclehook.md`, `docs/memoization.md`, `docs/work-avoidance.md` at v4.1.7
- `argo-workflows` `docs/variables.md` (RetryStrategy, Container/Script Templates, Exit Handler sections), `docs/environment-variables.md`, `docs/metrics.md` (`pod_restarts_total`), `docs/fields.md` at v4.1.7
- `argo-workflows` `docs/cli/argo_retry.md`, `docs/cli/argo_resubmit.md` at v4.1.7
- `argo-workflows` `examples/retry-backoff.yaml`, `examples/retry-container-to-completion.yaml`, `examples/retry-with-steps.yaml`, `examples/exit-handlers.yaml`, `examples/exit-handler-with-param.yaml`, `examples/life-cycle-hooks-tmpl-level.yaml`, `examples/memoize-simple.yaml` at v4.1.7
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go` at v4.1.7: `RetryStrategy`, `RetryPolicyActual`, `Backoff`, `RetryAffinity`, `RetryNodeAntiAffinity`, `Template.GetNodeType`, `LifecycleHook`, `LifecycleHooks`, `WorkflowSpec.GetExitHook`, `WorkflowStep.GetExitHook`, `DAGTask.GetExitHook`, `Memoize`, `MemoizationStatus`, `Cache`, `ShutdownStrategy.ShouldExecute`
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `operate`, `executeTemplate`, `processNodeRetries`, `buildRetryStrategyLocalScope`, `getChildNodeIdsAndLastRetriedNode`, `retryStrategy`, `podReconciliation`, `shouldAutoRestartPod`, `initializeCacheHitNode`, `updateAsCacheHitNode`
- `argo-workflows` `workflow/controller/exit_handler.go` (`runOnExitNode`, `resolveExitTmplArgument`), `workflow/controller/hooks.go` (`executeWfLifeCycleHook`, `executeTmplLifeCycleHook`, `generateLifeHookNodeName`) at v4.1.7
- `argo-workflows` `workflow/controller/steps.go`, `workflow/controller/dag.go` at v4.1.7: hook and exit-hook execution, cache saves for steps and DAG nodes
- `argo-workflows` `workflow/controller/retry_tweak.go` (`RetryOnDifferentHost`, `FindRetryNodeByName`), `workflow/util/retry/retry.go` (`GetFailHosts`, `AddHostnamesToAffinity`) at v4.1.7
- `argo-workflows` `workflow/controller/pod_restart.go` (`analyzePodForRestart`, `isRestartableReason`), `config/config.go` (`FailedPodRestartConfig`, `GetMaxRestarts`) at v4.1.7
- `argo-workflows` `workflow/controller/workflowpod.go`, `workflow/controller/workflowpod_deps.go` at v4.1.7: deadlines, `on-exit` label, `applyRetryOnDifferentHost`
- `argo-workflows` `workflow/controller/cache/cache.go` (`cacheKeyRegex`, `Entry`, `GetOutputsWithMaxAge`), `workflow/controller/cache/configmap_cache.go` (`load`, `save`, `validateConfigmap`), `workflow/controller/cache_gc.go`, `workflow/controller/controller.go` (`cacheGCPeriod`) at v4.1.7
- `argo-workflows` `util/errors/errors.go` (`IsTransientErr`, `matchTransientErrPattern`), `util/expr/env/env.go` (`asInt`) at v4.1.7
- `argo-workflows` `workflow/validate/validate.go` (`validateHooks`, retry policy check), `workflow/util/util.go` (`FormulateResubmitWorkflow`), `workflow/common/util.go` (`GenerateOnExitNodeName`) at v4.1.7
- `argo-workflows` `manifests/base/crds/full/argoproj.io_workflows.yaml` at v4.1.7: `memoize` required fields, `retryPolicy` enum
- `argo-workflows` `manifests/cluster-install-no-crds/workflow-controller-rbac/`, `manifests/namespace-install/workflow-controller-rbac/` at v4.1.7

## Key takeaways

- `retryStrategy` makes a `Retry` node whose children are attempts `name(0)`, `name(1)`, ...; the Retry node succeeds with the first successful attempt's outputs or ends with the last attempt's phase.
- `limit` counts retries, not attempts; no `limit` means unlimited, and back-off only waits when `limit` is set.
- Without an expression the default policy is `OnFailure`; with an expression and no policy it is `Always`, so the expression decides. `lastRetry.*` values are strings.
- `spec.retryStrategy` applies to every template without its own, including steps and DAG templates.
- `failedPodRestart` (off by default) recreates pods that failed before the main container started; it complements `retryStrategy`.
- Exit handlers run once the main graph and workflow-level hooks are done, survive the workflow deadline and `argo stop`, not `argo terminate`, and can only downgrade the final phase.
- Lifecycle hooks are expression-triggered templates that run once, in parallel, and block their parent until they finish.
- Memoization stores outputs in a labelled ConfigMap under a key that must match `^[a-zA-Z0-9][-a-zA-Z0-9]*$`; it needs ConfigMap `create` and `update` for the controller, and GC is off by default with a 30 s not-hit threshold once enabled.

## Common misconceptions

- **"`limit: 3` means three attempts."** It means three retries, four attempts in total.
- **"`OnTransientError` retries anything flaky."** It matches the attempt's message against a fixed list of network and etcd error strings plus `TRANSIENT_ERROR_PATTERN`; an exit code from your program never counts.
- **"Retries re-run only pods."** A `retryStrategy` on a steps or DAG template, or at workflow level, re-runs the whole sub-graph.
- **"An exit handler that succeeds makes the workflow succeed."** The workflow phase comes from the main graph; the exit handler can only make a success into `Failed` or `Error`.
- **"Hooks fire every time their expression is true."** They fire once and then run to completion even if the expression turns false.
- **"Hooks are fire-and-forget."** The step group, DAG or workflow waits for every triggered hook to finish.
- **"Memoization works with any key."** Dots, underscores, slashes and spaces make the key invalid and the node errors.
- **"Memoized results are only reused when outputs exist."** Since v3.5 any step can be memoized; a hit simply marks the node `Succeeded`.

## Self-check questions

1. A template has `retryStrategy: {limit: "2", expression: "asInt(lastRetry.exitCode) == 75"}`. The first attempt errors because its pod was deleted (exit code unknown). Is it retried? Why?
2. What is the effective `retryPolicy` for `retryStrategy: {limit: "5"}`, and for `retryStrategy: {limit: "5", expression: "true"}`?
3. With `backoff: {duration: "10s", factor: "3", cap: "1m"}` and `limit: "4"`, how long does the controller wait before each retry?
4. Why can `affinity.nodeAntiAffinity` leave an attempt `Pending` forever on a three-node cluster?
5. The main DAG succeeds, a workflow-level `running` hook is still sending a slow HTTP request, and the exit handler has not started. What is the workflow doing, and which function makes it wait?
6. A memoized template uses `key: "{{inputs.parameters.branch}}"` and is called with `feature/login`. What happens?
7. Ravi enables cache GC by setting `CACHE_GC_PERIOD=10m` and nothing else. What happens to the caches?
8. Which mechanism should handle a pod evicted for `DiskPressure` before its container starts, for a step that sends invoices?

> [!success]- Answers
> 1. No. With an expression and no policy, the policy is `Always`, so the error type is allowed, but the expression must also be true. `lastRetry.exitCode` is `"-1"` when there is no exit code, so `asInt(...) == 75` is false and the node stops with "retryStrategy.expression evaluated to false".
> 2. `OnFailure` for the first (no policy, no expression) and `Always` for the second (expression without policy), per `RetryPolicyActual`.
> 3. 10 s before the first retry, 30 s before the second, 90 s capped to 60 s before the third and fourth: `duration × factor^(n−1)` limited by `cap`, measured from when the previous attempt finished.
> 4. Each attempt adds the hosts of earlier failed attempts to a required `kubernetes.io/hostname NotIn` term. Once attempts have failed on all three nodes, no node satisfies the term and the pod cannot be scheduled.
> 5. It stays `Running`. `executeWfLifeCycleHook` returns "not completed" while a triggered hook node is unfulfilled, and `operate` returns before running the exit handler and before marking the phase.
> 6. The substituted key `feature/login` contains `/`, so `cacheKeyRegex` rejects it and the node errors with "invalid cache key: feature/login". Hash or sanitise the branch name.
> 7. Every ten minutes the controller deletes every entry not hit in the last 30 seconds (the default `CACHE_GC_AFTER_NOT_HIT_DURATION`), which in practice empties the caches and deletes the empty ConfigMaps. Set the not-hit duration as well.
> 8. `failedPodRestart`: the pod provably never started, so recreating it cannot send a duplicate invoice. A `retryStrategy` would also retry after the container ran, which is unsafe for that step.

## Exercises

1. Read `processNodeRetries` in `workflow/controller/operator.go` at v4.1.7 and draw it as a decision flowchart. Mark which branches return "continue" and which mark the Retry node final, and with which message.
2. Predict the node tree, names and phases for `examples/retry-with-steps.yaml` if `hello1` fails twice and then succeeds, and `hello2b` fails eleven times.
3. Design a retry policy for a step that calls a payment provider: which exit codes or messages may be retried, which must never be, and whether `failedPodRestart` is safe. Write it as a `retryStrategy` with an `expression`.
4. Read `executeWfLifeCycleHook` and `runOnExitNode` side by side and list every difference between how a workflow-level hook, a workflow-level exit handler and a step-level exit hook are triggered and resolved.
5. Design a memoization scheme for a monorepo build where each of 40 packages is built from its own source hash: cache names, key format, `maxAge`, locking, GC settings, and how you would invalidate one package's entry by hand.
6. Optional, on your own test cluster: run `examples/memoize-simple.yaml` twice, inspect the cache ConfigMap and the `memoizationStatus` of each run, then edit the entry's output value with `kubectl edit` and run it a third time.

## What changed in your mental model?

Before: retries, exit handlers, hooks and caching are small per-step conveniences, and a failed pod is a failed pod. After: they are all controller logic around the node tree. A retry is a parent node with attempt children, governed by a policy, an expression, a back-off clock and a deadline, and it can wrap whole sub-graphs. Infrastructure failures before a container starts are a separate, safer restart path. Exit handlers and lifecycle hooks are extra nodes that the controller waits for, so they shape completion and the final phase. Memoization is a ConfigMap of JSON entries checked after locks and before retries, with strict key rules and its own RBAC and GC settings.

## Can you explain this to a teammate?

A teammate added `retryStrategy: {limit: "5", retryPolicy: OnTransientError}` at workflow level "to make CI less flaky", and now failed builds take an hour to report. In two minutes, explain why the whole pipeline re-runs, why their test failures are not "transient" anyway, and what you would put on which template instead.

## Red-team this design

> The platform team publishes a "deploy" WorkflowTemplate. It has `spec.retryStrategy: {}` "so deploys always eventually succeed". The deploy step runs `kubectl apply` and then posts a release announcement to the company chat. A workflow-level `hooks.exit` with `expression: workflow.status != "Succeeded"` pages the on-call engineer. A `running` hook calls an internal HTTP endpoint that sometimes takes ten minutes. The build step is memoized with `key: "{{workflow.parameters.git-ref}}"`, and every team in the cluster uses the cache name `build-cache`. Cache GC was enabled with `CACHE_GC_PERIOD=1h`.

What can go wrong?

> [!success]- Discussion
> - **`spec.retryStrategy: {}`:** unlimited retries of every template, including the entrypoint steps template. A real bug loops forever, re-running the whole deploy, and each loop posts another release announcement because the announcement is a side effect. Set retries per leaf template with a `limit`, and never retry the announcement step.
> - **Exit hook expression:** workflow-level exit-hook expressions are not evaluated, so the on-call engineer is paged on every successful deploy too. Put the condition inside the exit template with `when`.
> - **Slow `running` hook:** hooks block completion. Every deploy waits up to ten minutes for the hook before the exit handler runs and the workflow finishes. Give the hook a timeout or move it to an asynchronous path.
> - **Cache key from `git-ref`:** refs like `release/1.4` contain `/` and make the node error; refs are also mutable, so a moved branch hits a stale entry. Key on the commit SHA.
> - **Shared `build-cache` name:** every team writes the same ConfigMap. Keys can collide across teams, anyone who can update the ConfigMap can rewrite cached build outputs that later deploys consume, and the 1 MiB limit is reached sooner. Use a cache per team and per pipeline, and restrict who can write it.
> - **GC with defaults:** entries not hit within 30 seconds are deleted every hour, so the cache is effectively useless. Set `CACHE_GC_AFTER_NOT_HIT_DURATION` too.

## Common interview and system-design question

*"How would you make a multi-step batch pipeline resilient to transient failures without duplicating side effects?"* A strong answer separates failure classes: failures before the work starts (scheduling, eviction, admission), which can always be retried safely, and failures after the work has started, which can only be retried if the step is idempotent. It describes per-step retry policies keyed on explicit signals (exit codes reserved for "retryable", error messages), bounded by an attempt limit, exponential back-off with a cap, and an overall time budget, with optional placement away from failing hosts. It keeps side effects in steps without retries or makes them idempotent with keys, uses an always-run finaliser for cleanup and notification that cannot mask failures, and caches pure steps by a content hash with a lock to prevent duplicate computation. Strong candidates map these to Argo's `retryStrategy`, `failedPodRestart`, exit handlers, lifecycle hooks and `memoize`, and mention their sharp edges: unlimited retries by default when `limit` is unset, hooks that block completion, and ConfigMap size limits.

## What to build next

Read [[08 - Synchronization, Parallelism and Workflow Restrictions]], which explains the locks and parallelism limits that run before memoization and retries in `executeTemplate`, and the controller-level restrictions that decide which Workflows may run at all.

**Next:** [[08 - Synchronization, Parallelism and Workflow Restrictions]]
