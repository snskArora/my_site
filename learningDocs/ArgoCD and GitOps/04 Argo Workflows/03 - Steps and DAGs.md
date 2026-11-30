#argocd #workflows #manifests #troubleshooting

# Steps and DAGs

> [!abstract] What you will learn
> - How a steps template runs: outer groups in sequence, steps inside a group in parallel, and exactly when a group and the whole template succeed or fail.
> - How a DAG template runs: tasks start as soon as their dependencies allow, roots attach to the DAG node, and the controller walks the graph backwards from its target tasks on every reconcile.
> - Enhanced `depends` logic: task results (`Succeeded`, `Failed`, `Errored`, `Skipped`, `Omitted`, `Daemoned`, `AnySucceeded`, `AllFailed`), how `dependencies` and bare names expand, and why the controller marks tasks `Omitted`.
> - Conditionals with `when`, loops with `withItems`, `withParam` and `withSequence`, and how expanded nodes are named and aggregated.
> - How failure propagates: `continueOn`, `dag.failFast`, template-level `failFast`, omitted branches inheriting a failure, and the "join task" pattern that lets a handled failure end in success.
> - The v4.0.7 rules for outputs of skipped and omitted steps, and how to read and debug a steps or DAG run.

## The problem

Asha's CI pipeline from [[01 - Workflow Concepts and Architecture]] was a straight line: build, then test and lint in parallel. Real pipelines branch. The integration tests should only run if the build produced an image. The test suite should fan out over however many shards a listing step finds. Lint failures should be reported but must not block a release. If any shard fails, a flaky-test report should run instead of the publish step. And somewhere at the end, the pipeline has to decide whether the run as a whole succeeded.

Every one of those requirements is a question about ordering and failure: what runs after what, what runs instead of what, and what a failure means for the things downstream of it. Argo Workflows answers them with two invocator templates. **Steps** model a pipeline as an ordered list of parallel groups. **DAGs** (directed acyclic graphs: tasks with "runs after" edges and no cycles) model it as a dependency graph. This chapter explains both precisely enough that you can predict, from the spec alone, which nodes will run, which will be skipped or omitted, and what phase the workflow will end in.

## Steps

A `steps` template is a "list of lists": "Outer lists will run sequentially and inner lists will run in parallel" (`docs/workflow-concepts.md`). In YAML, `- - name:` starts a new outer group and `  - name:` adds a step to the current group.

```yaml
# not-validated: template fragment
- name: main
  steps:
    - - name: build            # group 0
        template: build
    - - name: unit-test        # group 1, parallel
        template: unit
      - name: lint             # group 1, parallel
        template: lint
    - - name: package          # group 2
        template: package
```

Each `WorkflowStep` has `name`, `template` (or `templateRef` or `inline`), `arguments`, `when`, `continueOn`, `withItems` / `withParam` / `withSequence`, `hooks` and the deprecated `onExit` (use `hooks.exit` instead). Step names must be unique within the template and match `^[a-zA-Z0-9][-a-zA-Z0-9]*$`.

### How a steps template runs

`executeSteps` in `workflow/controller/steps.go` runs on every reconcile and walks the groups from the start:

1. It creates the steps node (type `Steps`) if needed, with a fresh scope.
2. For each group `i` it creates a `StepGroup` node named `<steps node>[i]`. Group 0 hangs off the steps node; every later group hangs off the outbound nodes of the previous group's children, so the node tree shows real "ran after" edges.
3. `executeStepGroup` handles one group: it resolves `{{steps.*}}` references from earlier groups, expands loops, evaluates each step's `when`, and calls `executeTemplate` for every step that should run, with node name `<group>.<step>`.
4. If the group is not finished, `executeSteps` returns; nothing in later groups starts. The next reconcile walks the same path, finds fulfilled groups already done, and continues where it stopped.
5. When a group is finished, the outputs of all its steps are added to the scope, so later groups can use `{{steps.<name>.outputs...}}`.
6. After the last group, the steps node gets its outbound nodes, its template outputs, and phase `Succeeded`.

### When a group, and the template, fails

A step group is finished only when every child is fulfilled, every lifecycle hook has completed, and every step-level exit handler has finished. Then `executeStepGroup` checks the children: the first child that is `Failed` or `Error` and whose step does not continue on that phase marks the group `Failed` with "child '<id>' failed". Siblings in the same group are not stopped; the group waits for all of them before deciding.

A failed group makes the whole steps node `Failed` with the group's message ("step group <id> was unsuccessful: ..."), and the remaining groups never start.

`continueOn` turns a failure into "keep going" for that step only:

```yaml
# not-validated: template fragment
- - name: lint
    template: lint
    continueOn:
      failed: true     # a non-zero exit does not fail the group
      error: false     # an error (image pull, pod deleted) still does
```

`ContinueOn` has two booleans, `failed` and `error`, matched against the node phase by `continues` in `pkg/apis/workflow/v1alpha1/workflow_types.go`. The step node still shows `Failed`; only the group's verdict changes.

## DAGs

A `dag` template lists `tasks`. Each `DAGTask` has the same fields as a step plus `dependencies` (a list of task names) or `depends` (a boolean expression over task results). `DAGTemplate` itself has `tasks`, `target` and `failFast`.

```mermaid
flowchart LR
    B["build"] --> L["lint"]
    B --> S["list-shards"]
    S --> T["test-shard<br/>(fan-out)"]
    T --> P["publish"]
    L --> P
    T --> R["report-flaky"]
    P --> D["done"]
    R --> D
```

### How a DAG template runs

`executeDAG` in `workflow/controller/dag.go`:

1. Creates the DAG node (type `DAG`) if needed.
2. Picks the **target tasks**: the space-separated `dag.target` if set, otherwise every task that no other task depends on (`findLeafTaskNames`, sorted by name "to execute tasks in a predictable order").
3. Calls `executeDAGTask` for each target. `executeDAGTask` is a depth-first walk backwards: it first recurses into the task's dependencies, then evaluates the task's `depends` logic, and only then executes the task. A `visited` map makes each task's evaluation happen once per reconcile.
4. Calls `assessDAGPhase` to decide whether the DAG is still running, failed, or succeeded.
5. On success, collects task outputs into the DAG template's outputs and marks the DAG node `Succeeded`.

Task nodes are named `<dag node>.<task>`. A task with no dependencies becomes a child of the DAG node; any other task becomes a child of the outbound nodes of each of its dependencies (`connectDependencies`). The edge is added only after the task's node exists, so a task held back by parallelism does not leave a dangling edge.

Because the walk starts at the targets, a task that no target depends on is never evaluated. That is how `target` works: the `dag-targets.yaml` example explains that with `target: E`, only "the tasks necessary to reach the target(s)" run. Targets can be parameterised (`target: "{{workflow.parameters.target}}"`).

### Enhanced `depends`

`depends` is a boolean expression over operands of the form `<task>.<result>` (v2.9 and later). The task results, from `docs/enhanced-depends-logic.md` and the `TaskResults` struct in `dag.go`:

| Result | True when the dependency |
|---|---|
| `.Succeeded` | Is in phase `Succeeded` |
| `.Failed` | Is in phase `Failed` ("exited with a non-0 exit code") |
| `.Errored` | Is in phase `Error` |
| `.Skipped` | Is `Skipped` (its `when` was false, or its loop list was empty) |
| `.Omitted` | Is `Omitted` (its own `depends` evaluated to false) |
| `.Daemoned` | Is a daemon node that is not `Pending` |
| `.AnySucceeded` | Is a fan-out (TaskGroup) and at least one expanded child `Succeeded` |
| `.AllFailed` | Is a fan-out with at least one child and every child `Failed` |

Operators are `&&`, `||` and `!`, with parentheses.

**Bare names and `dependencies`.** A task name without a result means "(task.Succeeded || task.Skipped || task.Daemoned)". `dependencies: [A, B]` is the same as `depends: "A && B"`. `expandDependency` in `workflow/common/ancestry.go` builds the expansion, and adds `.Errored` and `.Failed` to it if the *dependency* task has `continueOn.error` or `continueOn.failed`. That is how `continueOn` works in a DAG: the dependents' implicit condition also accepts the failure.

**Evaluation** (`evaluateDependsLogic` in `dag.go`):

- If any dependency is missing, not fulfilled, or still has unfinished lifecycle hooks, the task waits (`proceed = false`); nothing is recorded.
- Otherwise each dependency's results are put in scope, with `-` in task names replaced by `_` (the expression language does not allow `-` in identifiers), and the expression is evaluated with the expr library (`argoexpr.EvalBool`).
- True: the task runs. False: the controller creates a node of type `Skipped` in phase `Omitted` with the message "omitted: depends condition not met". An expression that fails to evaluate creates a `Skipped` node in phase `Error` with "unable to evaluate expression ...".

**Rules enforced at submission** (`validateDAG` in `workflow/validate/validate.go` and the v4 CRD's CEL rules):

- If any task in a DAG uses `depends`, no task in that DAG may use `dependencies` ("cannot use both 'depends' and 'dependencies' in the same DAG template") or `continueOn` ("cannot use 'continueOn' when using 'depends'. Instead use 'dep-task.Failed'/'dep-task.Errored'"). The CRD enforces the same per task.
- Task names may not start with a digit when dependencies are used.
- Every referenced task must exist ("dependency '%s' not defined"); results must be one of the eight above (`ValidateTaskResults`); `.AnySucceeded` and `.AllFailed` require the dependency to have `withItems`, `withParam` or `withSequence`.
- The graph must have no cycles ("dependency cycle detected: A->B->A").
- An argument that starts with `{{tasks.X.` must name a task in the current task's ancestry ("missing dependency 'X' for parameter 'p'"). A DAG task can only read outputs of tasks it depends on, directly or transitively, because `buildLocalScopeFromTask` only puts ancestors in scope.
- `dag.tasks` is capped at 200 items by the v4 full CRD ([[01 - Workflow Concepts and Architecture]]).

### How the DAG decides its phase

`assessDAGPhase` walks the DAG breadth-first from the DAG node's children:

- If it meets any node that is not yet fulfilled, the DAG is `Running`. A DAG never finishes while any task it started is still running.
- Each node passes a **branch phase** to its children: the node's own phase if it completed, otherwise its parent's. An `Omitted` (or `Skipped`) node never completes, so it **inherits the branch phase of its parent**, with `Failed` or `Error` preferred over `Succeeded` when several paths reach it. The source comment: "if a task in a branch fails, all of its descendents will be considered Failed unless they themselves complete with a different phase".
- Each target task ends with a deduced phase. A target that failed but has `continueOn` for that phase is ignored.
- With `dag.failFast` true (the default when unset), the first target whose branch failed fails the DAG. With `failFast: false`, any target without a node yet keeps the DAG `Running`, so every branch gets its chance before the verdict.
- If the workflow is being stopped or terminated (and the DAG is not part of an exit handler), the DAG is `Failed`.

Two consequences surprise people.

**A handled failure still fails the DAG.** If `unit` fails, `publish` (depends `unit`) is omitted and inherits `Failed`. A `notify-failure` task (depends `unit.Failed`) runs and succeeds, but `publish` is still a target with a deduced `Failed`, so the DAG and the workflow fail. To make a handled failure end in success, add a **join task** that every path flows into and that runs either way, for example `depends: "(publish.Succeeded || publish.Omitted) && (notify-failure.Succeeded || notify-failure.Omitted)"`. The join task completes with `Succeeded`, and because it completed, its own phase becomes the branch phase for the only target. The Example uses this pattern.

> [!warning] What `dag.failFast` does and does not do
> The `DAGTemplate.FailFast` field comment says the DAG stops "scheduling new steps, as soon as it detects that one of the DAG nodes is failed" and then "waits until all DAG nodes are completed before failing the DAG itself"; the DAG walk-through says "when one task fails, no new tasks will be scheduled". In `dag.go` at v4.1.7, the flag is read only in `assessDAGPhase`; `executeDAGTask` still starts any task whose `depends` condition is satisfied, and the DAG stays `Running` while any started node is unfulfilled. The visible difference is for target tasks that have not been started when everything else is finished, typically because `parallelism` held them back: with `failFast` they are abandoned and the DAG fails, without it they are started. To actually stop launching new children after the first failure, use the template-level `failFast: true` described below. This reading of the code is worth checking against your own workflows before you rely on either behaviour.

### Template-level `failFast` and `parallelism`

Separate from `dag.failFast`, every steps or DAG *template* has two fields that `validateLeaf` rejects on leaf templates:

- **`parallelism`** "limits the max total parallel pods that can execute at the same time within the boundaries of this template invocation"; pods of nested steps or DAG templates do not count. Children beyond the limit are not created this reconcile (`ErrParallelismReached`) and are retried later ([[08 - Synchronization, Parallelism and Workflow Restrictions]]).
- **`failFast`** (default false; `IsFailFast` requires an explicit `true`) "will fail this template if any of its child pods has failed. This is useful for when this template is expanded with `withItems`". In `checkParallelism`, once the template has an unsuccessful child, no new children are started; when no child pods are active any more, the template node (and for steps, the current step group) is marked `Failed` with "template has failed or errored children and failFast enabled".

## Conditionals with `when`

A step or task with `when` runs only if the expression is true. The walk-through notes that the syntax "is implemented by `govaluate`".

What `shouldExecute` in `steps.go` does with it, after `{{...}}` substitution:

- Parses the string with govaluate. Every bare word that govaluate sees as a variable is turned into a string literal, so `{{steps.flip.outputs.result}} == heads` works without quoting `heads`.
- Requires a boolean result ("Expected boolean evaluation for '%s'").
- On a parse error with "Invalid token" it adds the hint "try wrapping the affected expression in quotes".

If the result is false, a node of type `Skipped` in phase `Skipped` is created with "when '<expr>' evaluated false". If evaluating `when` itself fails, a `Skipped` node in phase `Error` is created and, in steps, the whole group errors.

The walk-through warns that parameter values containing quotes can break the govaluate expression; the remedy is an expr expression tag, for example `when: "{{=inputs.parameters['may-contain-quotes'] == 'example'}}"` ([[04 - Parameters, Variables and Expressions]]).

`when` is resolved before the rest of the step or task. If a step will not run, the controller does not try to resolve its other references (`resolveReferences`, `resolveDependencyReferences`), so a skipped step's body can refer to outputs that will never exist.

## Loops: `withItems`, `withParam`, `withSequence`

Any step or task can be expanded into parallel copies:

| Field | Items come from | Notes |
|---|---|---|
| `withItems` | A literal list in the spec: strings, numbers, booleans, lists or maps | Maps are addressed as `{{item.key}}` |
| `withParam` | A string that must parse as a JSON list, usually `{{steps.X.outputs.result}}` or a parameter | Parse failure: "withParam value could not be parsed as a JSON list" (unless `when` is false) |
| `withSequence` | `count`, or `start` and `end`, with an optional printf `format` | Only one of `count` or `end`; counting down works when `start > end` (`expandSequence`) |

`processItem` in `operator.go` substitutes `{{item}}` (and `{{item.<key>}}` for maps) into a copy of the step or task and names each copy `<name>(<index>:<value>)`, with parentheses removed from the value and map entries rendered as sorted `key:value` pairs, for example `test-shard(2:shard-c)`.

In a DAG, an expanded task gets a **TaskGroup** node named after the task, with the copies as its children. Its phase is `Succeeded` when all copies succeeded, otherwise the phase of a failed copy. Dependents depend on the group: `test-shard` means all copies succeeded or were skipped; `test-shard.AnySucceeded` and `test-shard.AllFailed` look inside. In steps there is no group node; the copies are children of the step group.

An empty list produces a single `Skipped` node with "Skipped, empty params". Later references to a loop's outputs are aggregated: `{{steps.X.outputs.parameters.p}}` or `{{tasks.X.outputs.parameters.p}}` becomes a JSON array of the copies' values ([[04 - Parameters, Variables and Expressions]]).

## Outputs of skipped and omitted nodes

A skipped or omitted node never ran, so it has no outputs. The rules changed in v4.0.7 (and v3.7.16); `docs/upgrading.md` and the variables page describe the current behaviour:

1. If the producing template declares `valueFrom.default` for the output, references resolve to that default.
2. Otherwise the output is *absent*. An argument that consists only of such a reference lets the consuming input's `default` apply; an expression tag sees `nil`, so `{{= tasks.p.outputs.parameters.msg ?? 'none'}}` works.
3. An unhandled absent reference "fails the node with a terminal error (it is not retried)". Before v4.0.7, simple references "requeued forever" and the workflow hung.

The code side is `markAbsentOptionalArgs` (called in both `resolveReferences` and `resolveDependencyReferences` before substitution) and `addSkippedNodeOutputsToScope`. The one exception is a step or task whose own `when` is false: it never runs, so absent references in its body are left alone.

The enhanced-depends page at the tag still says such references "resolve to empty strings"; the upgrade notes, the variables page and the code supersede that sentence.

## Steps or DAG

| Question | Steps | DAG |
|---|---|---|
| Shape | Ordered groups; everything in group *n+1* waits for all of group *n* | Each task waits only for its own dependencies |
| Parallelism | Only within a group | As much as the graph allows |
| Reading outputs | Any step in an earlier group | Only ancestors |
| Failure handling | `continueOn` per step; a failed group stops the template | `depends` on results, or `continueOn` with `dependencies`; omitted branches inherit failure |
| Conditional branches | `when` | `when` and `depends` |
| Run a subset | Not built in | `target` |
| Node names | `wf[0].build` | `wf.build` |
| Good for | Linear pipelines with parallel stages, recursion with `when` | Fan-out and fan-in, diamond shapes, result-based branching |

Both can call each other: a DAG task can call a steps template and vice versa. Templates can also be written inline in a step or task (`inline`, v3.2 and later), but the inline-templates page warns "You can only inline once. Inline a DAG within a DAG will not work".

## Example

Asha's CI as a DAG. Lint failures are tolerated, tests fan out over a listed set of shards, a failed shard triggers a flaky-test report instead of publishing, and a join task makes the verdict explicit. The `deploy-staging` task calls a steps template.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: ci-dag-
  namespace: pipelines
spec:
  entrypoint: main
  serviceAccountName: ci-runner
  templates:
    - name: main
      dag:
        tasks:
          - name: build
            template: run
            arguments:
              parameters: [{name: cmd, value: "make build"}]
          - name: lint
            template: run
            depends: build
            arguments:
              parameters: [{name: cmd, value: "make lint"}]
          - name: list-shards
            template: list-shards
            depends: build
          - name: test-shard
            template: run
            depends: list-shards
            withParam: "{{tasks.list-shards.outputs.result}}"
            arguments:
              parameters: [{name: cmd, value: "make test SHARD={{item}}"}]
          - name: publish
            template: deploy-staging
            depends: "test-shard.Succeeded && (lint.Succeeded || lint.Failed)"
          - name: report-flaky
            template: run
            depends: "test-shard.AnySucceeded && !test-shard.Succeeded"
            arguments:
              parameters: [{name: cmd, value: "make flaky-report"}]
          - name: done
            template: verdict
            depends: "(publish.Succeeded || publish.Omitted) && (report-flaky.Succeeded || report-flaky.Omitted)"
            arguments:
              parameters:
                - name: published
                  value: "{{tasks.publish.status}}"

    - name: deploy-staging
      steps:
        - - name: apply
            template: run
            arguments:
              parameters: [{name: cmd, value: "make deploy ENV=staging"}]
        - - name: smoke
            template: run
            continueOn:
              failed: true
            arguments:
              parameters: [{name: cmd, value: "make smoke ENV=staging"}]
        - - name: rollback
            template: run
            when: "{{steps.smoke.status}} == Failed"
            arguments:
              parameters: [{name: cmd, value: "make rollback ENV=staging"}]

    - name: list-shards
      script:
        image: registry.example.com/build/python:3.13
        command: [python]
        source: |
          import json
          print(json.dumps(["shard-a", "shard-b", "shard-c"]))

    - name: verdict
      inputs:
        parameters:
          - name: published
      script:
        image: registry.example.com/build/python:3.13
        command: [python]
        source: |
          import sys
          status = "{{inputs.parameters.published}}"
          print("publish status:", status)
          sys.exit(0 if status == "Succeeded" else 1)

    - name: run
      inputs:
        parameters:
          - name: cmd
      container:
        image: registry.example.com/build/golang:1.25
        command: [sh, -c]
        args: ["{{inputs.parameters.cmd}}"]
```

Predicted runs:

- **Everything passes.** `build`, then `lint` and `list-shards` in parallel, then three `test-shard(i:shard-x)` copies under a `test-shard` TaskGroup. `publish` runs (and inside it `apply`, `smoke`, and a `Skipped` `rollback`). `report-flaky` is `Omitted`. `done` runs, sees `Succeeded`, exits 0. The DAG's only target is `done`, so the workflow `Succeeded`.
- **Lint fails.** `lint` is `Failed`, but `publish` accepts `lint.Failed`. The workflow still `Succeeded`; `lint` shows as failed in the node tree.
- **One shard fails.** The group is `Failed`; `publish` is `Omitted`; `report-flaky` runs. `done` runs because both its inputs are succeeded-or-omitted, receives `published = Omitted`, and exits 1, so the workflow `Failed`, deliberately. Without the explicit check in `verdict`, the join task would turn a failed test run into a green workflow; this is exactly the trade-off the join pattern forces you to decide.
- **Smoke test fails.** `smoke` is `Failed` but continues; `rollback` runs; the steps node `Succeeded`, so `publish` is `Succeeded` and the workflow `Succeeded` even though staging was rolled back. If that is not what you want, drop `continueOn` and run the rollback from an exit hook instead ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]).

> [!info] Built from `docs/walk-through/steps.md`, `docs/walk-through/dag.md`, `docs/enhanced-depends-logic.md`, `docs/walk-through/conditionals.md`, `docs/walk-through/loops.md` and `examples/dag-targets.yaml` at v4.1.7, checked against the v4.1.7 full CRDs. The predicted runs follow `executeStepGroup`, `evaluateDependsLogic` and `assessDAGPhase` at the tag.

## Under the hood

The two walks, in the order the code runs at v4.1.7.

```mermaid
sequenceDiagram
    participant ET as executeTemplate
    participant D as executeDAG
    participant T as executeDAGTask
    participant A as assessDAGPhase
    ET->>D: DAG template
    D->>D: create DAG node, find targets
    loop each target
        D->>T: executeDAGTask(target)
        T->>T: already visited? fulfilled? run hooks, exit handler
        T->>T: recurse into dependencies first
        T->>T: evaluateDependsLogic: wait, omit, or run
        T->>T: resolveDependencyReferences, expandTask
        T->>ET: executeTemplate per expanded task
    end
    D->>A: BFS over children with branch phases
    A-->>D: Running, Failed, Error or Succeeded
    D->>D: outputs, outbound nodes, mark phase
```

**Steps** (`workflow/controller/steps.go`):

1. `executeSteps` creates or loads the `Steps` node and a `stepsContext` with the node's ID as `boundaryID`. A deferred function kills daemoned children once the node is fulfilled.
2. For each group: create or reopen the `StepGroup` node; link it under the previous group's outbound nodes (or under the previous group itself if it was empty, the "corner case" for empty `withParam`).
3. `executeStepGroup` returns at once if the group and all its children are fulfilled. Otherwise `resolveReferences` substitutes each step in parallel (bounded at 500 concurrent goroutines): first `when`, returning early for a step that will not run; then `markAbsentOptionalArgs`; then a strict substitution where a missing `steps.*` or `tasks.*` variable requeues the workflow (`ErrRequeue`) instead of failing; then artifact references.
4. `expandStepGroup` expands loops with `expandStep`, which clears `withItems`, `withParam` and `withSequence` before marshalling each copy (the comment notes these fields "can be very large" and copying them per item once used gigabytes of memory).
5. Each step: `shouldExecute(step.When)`; skip, or `executeTemplate(<group>.<step>, ...)`. `ErrParallelismReached` and `ErrMaxDepthExceeded` are tolerated (the step will be tried again), `ErrDeadlineExceeded` ends this reconcile, `ErrTimeout` fails the group, any other error errors the group with "step group deemed errored due to child %s error".
6. Completion check: set `steps.<name>.status`, run lifecycle hooks and step exit handlers, require everything fulfilled, then apply `ContinuesOn` to failed children.
7. Back in `executeSteps`: a failed group fails the steps node; a successful one adds outputs to scope (aggregated for expanded steps via `processAggregateNodeOutputs`).

**DAG** (`workflow/controller/dag.go`):

1. `executeDAG` builds a `dagContext` with caches for resolved dependencies and expanded `depends` strings ("Because this resolved 'depends' is computed using regex and regex is expensive, we cache the results"), computes targets, re-executes daemoned tasks first, then calls `executeDAGTask` per target and inspects target exit handlers.
2. `executeDAGTask` for a task that already has a fulfilled node only runs its hooks and exit handler, records metrics, and releases its synchronization lock. For a new task: recurse into dependencies, `evaluateDependsLogic`, then `resolveDependencyReferences` (same `when`-first, absent-output and strict-substitution rules as steps, with scope built only from the task's ancestry by `GetTaskAncestry`), then `expandTask`. For an expanded task it creates the `TaskGroup` node before the copies. Each copy is checked with `shouldExecute` and executed; at the end the group gets its aggregate phase.
3. `assessDAGPhase` as described above. `completableTaskGroupPhase` also heals a TaskGroup left `Running` although all its children are fulfilled (which can happen after a retry), so it cannot hold the DAG forever.
4. On `Failed` or `Error`, outbound nodes are set and the DAG node is marked. On success, the DAG collects task outputs (including aggregated outputs of TaskGroups and declared outputs of skipped tasks) into its own outputs, saves them to the memoization cache if configured, sets outbound nodes from the targets, and marks `Succeeded`.

**Validation** (`workflow/validate/validate.go`): `validateSteps` checks names, uniqueness, loops, arguments and that every `{{...}}` resolves in a scope built group by group. `validateDAG` sorts tasks, checks names, the `depends`/`dependencies`/`continueOn` exclusivity, dependency existence, result names, items-based results, cycles (`verifyNoCycles`), targets (`validateDAGTargets`), and that `{{tasks.X...}}` arguments only refer to ancestors (`validateDAGTaskArgumentDependency`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| DAG fails although the failure was "handled" by a task depending on `X.Failed` | An omitted target inherits its parent's `Failed` branch phase | Add a join task that depends on succeeded-or-omitted of every branch end, and make it decide the verdict |
| A task you expected to run is `Omitted` | Its `depends` was false: often a bare name (which means Succeeded, Skipped or Daemoned) after a failure | Use explicit results, for example `X.Succeeded \|\| X.Failed` |
| Submission rejected: "cannot use 'continueOn' when using 'depends'" | Any task in the DAG uses `depends` | Replace `continueOn` with `.Failed` / `.Errored` in the dependents' `depends` |
| Submission rejected: "missing dependency 'x' for parameter 'p'" | A task reads `{{tasks.x...}}` without depending on `x` | Add `x` to its dependencies |
| Submission rejected: "uses an items-based condition such as .AnySucceeded or .AllFailed but does not contain any items" | `.AnySucceeded` or `.AllFailed` on a task without a loop | Use `.Succeeded` / `.Failed` |
| Node fails with a terminal error about an absent output (v4.0.7 and later) | A reference to an output of a skipped or omitted step with no default anywhere | Add `valueFrom.default` on the producer, a `default` on the consumer input, or `??` in an expression |
| Step group errors: "Invalid 'when' expression ... (hint: try wrapping the affected expression in quotes)" | A substituted value contains characters govaluate cannot parse | Quote the value or use an expression tag `{{= ...}}` |
| "withParam value could not be parsed as a JSON list" | The producing step printed extra lines, or a non-list | Print exactly one JSON list; log to stderr |
| Steps template stops after a group although some steps succeeded | One sibling in the group failed without `continueOn` | Add `continueOn`, or move the step out of the group |
| Workflow green although a step "failed" | `continueOn` or a join task absorbed it | Make the absorbing step check the outcome, or use an exit hook for cleanup instead |
| Some tasks never start after a failure, DAG fails with tasks not run | `dag.failFast` (default true) abandoned target tasks that had not started, for example because of `parallelism` | Set `failFast: false` on the DAG if every branch must run |
| Fan-out keeps launching after the first failure | Template-level `failFast` is false by default | Set `failFast: true` on the steps or DAG template |
| A task outside every target's ancestry never runs | `dag.target` set, or the task is not reachable from any target | Check `target`; remember a task with no dependents is itself a target |

## Debugging

- **See the graph and the verdict per node.** `argo get <wf>` prints the tree with phases and messages: "omitted: depends condition not met", "when '...' evaluated false", "Skipped, empty params", "child '...' failed", "step group ... was unsuccessful", "template has failed or errored children and failFast enabled".
- **Only the problems.** `argo get <wf> --status Failed` filters the tree; `kubectl get wf <wf> -o jsonpath='{range .status.nodes.*}{.displayName}{"\t"}{.type}{"\t"}{.phase}{"\t"}{.message}{"\n"}{end}'` gives the raw list including `Omitted` and `Skipped` nodes.
- **Check `depends` without running.** `argo lint` validates task names, results, ancestry and cycles. To predict the outcome, write down each dependency's phase and evaluate the expanded expression by hand, remembering that a bare name expands to `(X.Succeeded || X.Skipped || X.Daemoned)` plus any `continueOn` phases of `X`.
- **Controller logs.** For DAGs: "All of node dependencies completed" with `nodeName` and `dependencies` when a task is about to run, and "Outbound nodes set". For steps: "Skipping" with `childNodeName` and `skipReason`, "Step group node deemed failed", and at debug level "Workflow step group node not yet completed" and "was unable to find variable" (an unresolved reference that causes a requeue).
- **A workflow that seems stuck.** Look for a node waiting on an unresolved reference (debug log "was unable to find variable"), a step group waiting on an exit handler or hook, or children held back by `parallelism` ("template active children parallelism exceeded" in the logs).

## When to use steps or a DAG

| Situation | Choose | Why |
|---|---|---|
| A few stages, each a set of parallel jobs | Steps | Easiest to read; outputs of any earlier stage are in scope |
| Fan-out over a dynamic list, then fan-in | DAG with `withParam` and a TaskGroup dependency, or steps with `withParam` | Both work; the DAG lets unrelated branches proceed independently |
| Different work depending on whether something failed | DAG with `depends` on `.Failed` / `.Succeeded` | Result-aware edges; plan a join task for the verdict |
| Tolerate one failing step | `continueOn` (steps, or a DAG using `dependencies`) | Simplest; the node still shows as failed |
| Run only part of a big graph | DAG `target` | Executes only the target's ancestry |
| Stop launching more copies after the first failure | Template-level `failFast: true` with `parallelism` | `dag.failFast` alone does not stop already-eligible tasks from starting |
| Loop until a condition holds | Steps template that calls itself with `when` (recursion, up to the 100-level depth limit) | DAGs cannot express cycles |

## Sources

- `argo-workflows` `docs/workflow-concepts.md`, `docs/walk-through/steps.md`, `docs/walk-through/dag.md`, `docs/walk-through/conditionals.md`, `docs/walk-through/loops.md` at v4.1.7
- `argo-workflows` `docs/enhanced-depends-logic.md`, `docs/variables.md` ("Outputs of Skipped and Omitted Nodes"), `docs/upgrading.md` ("Upgrading to v4.0.7 and v3.7.16"), `docs/inline-templates.md` at v4.1.7
- `argo-workflows` `examples/dag-targets.yaml`, `examples/dag-disable-failFast.yaml` at v4.1.7
- `argo-workflows` `workflow/controller/steps.go` at v4.1.7: `executeSteps`, `executeStepGroup`, `updateOutboundNodes`, `shouldExecute`, `resolveReferences`, `expandStepGroup`, `expandStep`
- `argo-workflows` `workflow/controller/dag.go` at v4.1.7: `executeDAG`, `executeDAGTask`, `assessDAGPhase`, `completableTaskGroupPhase`, `evaluateDependsLogic`, `TaskResults`, `resolveDependencyReferences`, `buildLocalScopeFromTask`, `findLeafTaskNames`, `expandTask`
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `processItem`, `generateNodeName`, `expandSequence`, `checkParallelism`
- `argo-workflows` `workflow/common/ancestry.go` at v4.1.7: `GetTaskDependencies`, `getTaskDependsLogic`, `expandDependency`, `ValidateTaskResults`, `GetTaskAncestry`
- `argo-workflows` `workflow/validate/validate.go` at v4.1.7: `validateSteps`, `validateDAG`, `validateDAGTaskArgumentDependency`, `validateDAGTargets`, `verifyNoCycles`, `validateLeaf`
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go` at v4.1.7: `WorkflowStep`, `DAGTemplate`, `DAGTask` (CEL rules), `ContinueOn`, `Sequence`, `Template.Parallelism`, `Template.FailFast`, `IsFailFast`
- `argo-workflows` `test/e2e/functional_test.go` at v4.1.7: `TestWorkflowParallelismStepFailFast`, `TestWorkflowParallelismDAGFailFast`

## Key takeaways

- Steps: group *n+1* starts only when every node in group *n*, its hooks and its exit handlers are finished; one failing sibling without `continueOn` fails the group and the template, and later groups never start.
- DAG: the controller walks backwards from the target tasks on each reconcile, starts a task when its `depends` is true, and marks it `Omitted` when it is false.
- A bare name in `depends` means Succeeded, Skipped or Daemoned; `dependencies: [A, B]` means `A && B`; `continueOn` on a dependency adds `.Failed` / `.Errored` to that expansion. Mixing `depends` with `dependencies` or `continueOn` in one DAG is rejected.
- A DAG task can only read outputs of its ancestors; a steps step can read outputs of any earlier group.
- Omitted targets inherit their parent's failure, so a handled failure still fails the DAG unless a join task completes the branch. Decide the verdict deliberately in that join task.
- `dag.failFast` affects only how targets that never started are judged; template-level `failFast: true` is what stops new children from starting.
- Since v4.0.7, outputs of skipped and omitted nodes resolve to a default or are absent; unhandled absent references fail the node instead of hanging the workflow.

## Common misconceptions

- **"Steps in the same group stop as soon as one fails."** The group waits for all siblings and only then fails.
- **"A DAG task can use any other task's output."** Only outputs of its ancestors are in scope; validation rejects other `{{tasks.X}}` arguments.
- **"If I handle the failure with a `.Failed` task, the workflow succeeds."** The omitted happy-path target still deduces `Failed`. Add a join task.
- **"`continueOn` makes the node green."** The node stays `Failed`; only the group or the dependents treat it as acceptable.
- **"`depends: A` means A succeeded."** It means A succeeded, was skipped, or is a running daemon.
- **"`dag.failFast` stops the DAG from starting new tasks."** At v4.1.7 eligible tasks still start; the flag changes how unstarted targets are judged. Template-level `failFast` stops new children.
- **"Outputs of skipped steps are empty strings."** Since v4.0.7 they are a declared default or absent, and an absent reference that nobody handles fails the node.

## Self-check questions

1. A steps template has groups `[a]`, `[b, c]`, `[d]`. Step `b` fails (no `continueOn`) after 1 minute; `c` runs for 10 minutes and succeeds. When is the steps node marked failed, and does `d` run?
2. Write the expanded `depends` string the controller evaluates for task `D` with `dependencies: [B, C]`, where `B` has `continueOn: {failed: true}`.
3. In a DAG with `depends`, `unit` fails. `publish` has `depends: unit`, `alert` has `depends: unit.Failed`. Both are leaves. What are the phases of `publish`, `alert`, the DAG and the workflow, and why?
4. Fix the DAG from question 3 so the workflow succeeds when the alert ran, without changing `publish` or `alert`.
5. Why does `validateDAG` reject `{{tasks.lint.outputs.result}}` as an argument of a task that only depends on `build`, while a steps template could read `{{steps.lint.outputs.result}}` from a later group?
6. A task loops over `withParam` with 50 items and the DAG template has `parallelism: 5`. Item 3 fails. What happens with `failFast` unset on the template, and with `failFast: true` on the template?
7. A step reads `{{steps.optional.outputs.parameters.msg}}` where `optional` was skipped by its `when`, the producer has no default, and the consumer's input has no default. What happens at v4.1.7, and what happened before v4.0.7?

> [!success]- Answers
> 1. At about 10 minutes. `executeStepGroup` only judges the group once every child is fulfilled, so it waits for `c`; then `b` is `Failed` without `continueOn`, the group is marked `Failed` with "child '...' failed", the steps node is marked `Failed`, and `d` never starts.
> 2. `(B.Succeeded || B.Skipped || B.Daemoned || B.Failed) && (C.Succeeded || C.Skipped || C.Daemoned)`. `expandDependency` adds `.Failed` for `B` because `B.continueOn.failed` is true.
> 3. `publish` is `Omitted` (its bare-name condition is false), `alert` runs and `Succeeded`. In `assessDAGPhase`, `publish` never completed, so it inherits `unit`'s branch phase `Failed`; it is a target, so with the default `failFast` the DAG is `Failed`, and so is the workflow.
> 4. Add a join task, for example `done` with `depends: "(publish.Succeeded || publish.Omitted) && (alert.Succeeded || alert.Omitted)"`. It becomes the only target. It runs and completes `Succeeded`, and because it completed, its own phase is used as the target's phase. Whether that is the right verdict is a design decision: you may want `done` to check what happened.
> 5. A DAG task's scope contains only its ancestors (`buildLocalScopeFromTask` uses `GetTaskAncestry`), and `validateDAGTaskArgumentDependency` rejects `{{tasks.X.` arguments for non-ancestors ("missing dependency 'lint' for parameter ..."). In steps, outputs of every step in every earlier group are added to the scope as groups finish, so a later group can read them.
> 6. Unset (false): the remaining items keep being started, five at a time, until all 50 have run; the TaskGroup ends `Failed`. With `failFast: true` on the template, `checkParallelism` stops starting new children as soon as there is an unsuccessful child, and once no child pods are active the template node is marked `Failed` with "template has failed or errored children and failFast enabled".
> 7. At v4.1.7 the output is absent and the reference is unhandled, so the consuming node fails with a terminal error (not retried). Before v4.0.7, a simple tag like this requeued forever and the workflow appeared stuck.

## Exercises

1. Read `assessDAGPhase` in `workflow/controller/dag.go` and trace the BFS for a diamond A → (B, C) → D where B fails and D depends on `B && C`. Write down the branch phase passed along every edge and the final DAG phase.
2. Take the Example and predict the full node tree (names, types, phases) for the case where `list-shards` prints `[]`. Check your answer against `expandTask` and the "Skipped, empty params" path.
3. Convert a steps template you know into a DAG and list what changes: parallelism, which outputs each task can read, and failure behaviour.
4. Design `depends` expressions for a release DAG with tasks `build`, `scan`, `sign`, `publish`, `notify-security` and `done`, where a failed scan must notify security, skip signing and publishing, and still produce a `Failed` workflow. Explain how the join task decides.
5. Read `expandDependency` and `getTaskDependsLogic` in `workflow/common/ancestry.go` and explain in one paragraph why the controller forbids `continueOn` once any task uses `depends`.
6. Optional, on your own test cluster: run `examples/dag-disable-failFast.yaml` from the repository at v4.1.7 with and without `failFast: false`, record which tasks run, and compare with the warning in this chapter.

## What changed in your mental model?

Before: steps are "sequential", DAGs are "parallel", and a failure stops things. After: both are graphs the controller re-walks on every reconcile. Steps judge each group only when all its members are done; DAGs evaluate a boolean expression over each dependency's result and record the outcome as running, skipped or omitted. A DAG's verdict comes from its target tasks, and omitted targets inherit their branch's failure, so how a pipeline handles failure is something you design explicitly, usually with a join task, rather than something that falls out of `continueOn`.

## Can you explain this to a teammate?

A teammate added a `notify-on-failure` task with `depends: tests.Failed` and is puzzled that the workflow is still red when the notification ran. In two minutes, explain omitted nodes, how `assessDAGPhase` passes a failed branch phase down to omitted targets, and what a join task is and what it should check.

## Red-team this design

> The release DAG uses `depends` throughout. Every task that might fail has a sibling `cleanup-<task>` with `depends: <task>.Failed`, and the team considers the pipeline "fully handled". To keep releases moving, the final `promote` task has `depends: "scan || scan.Failed || scan.Errored"` and reads `{{tasks.sign.outputs.parameters.digest}}` although it only depends on `scan`. A fan-out over 400 services runs with `parallelism: 20` and no template-level `failFast`. The test results step uses `continueOn` "to collect reports even when tests fail".

What can go wrong?

> [!success]- Discussion
> - **Cleanup siblings do not make the workflow green:** every omitted happy-path task that is a target inherits `Failed`, so the workflow fails anyway and the team learns to ignore red runs. Add a join task that decides the verdict, and make it fail when a security-relevant step failed.
> - **`promote` accepts a failed or errored scan:** a vulnerable image can be promoted. Security gates should depend on `.Succeeded` only.
> - **Reading `sign` without depending on it:** validation rejects it ("missing dependency 'sign' for parameter ..."); and if `sign` were an ancestor that was omitted, since v4.0.7 the absent output fails `promote` unless a default exists. Depend on `sign.Succeeded` explicitly.
> - **`continueOn` on tests in a DAG that uses `depends`:** rejected at submission ("cannot use 'continueOn' when using 'depends'"). Express it as `tests.Succeeded || tests.Failed` in the reporting task instead.
> - **400-way fan-out without template `failFast`:** a systematic failure (bad base image) still runs all 400 copies, 20 at a time. Set `failFast: true` on the template so new copies stop after the first failure, and size `parallelism` to what the cluster can absorb.
> - **400 tasks in one DAG:** if the 400 services were written as individual tasks rather than one looping task, the v4 full CRD's 200-task limit rejects the manifest.

## Common interview and system-design question

*"Design the execution model for a pipeline engine that supports sequential stages, dependency graphs, conditional branches and failure handling. How does the engine decide whether a run succeeded?"* A strong answer distinguishes two models: ordered stages that are judged only when all members finish, and a dependency graph where each edge carries a condition over the upstream result (succeeded, failed, errored, skipped, omitted). It describes an idempotent evaluator that, on each pass, walks back from the graph's sinks, starts nodes whose conditions are true, and records nodes whose conditions are false as omitted so that the decision is visible and stable. For the verdict it explains judging the sinks, propagating a failed branch to omitted descendants, and offering a join node to make "handled" failures explicit. It covers fan-out with aggregate conditions (any succeeded, all failed), scoping so that a node can only read outputs of its ancestors, validation (no cycles, no references to non-ancestors), and the difference between stopping new work after a failure and merely deciding the final phase. Strong candidates note that Argo Workflows implements this with `depends`, `Omitted` nodes and `assessDAGPhase`, and that its `failFast` flags split those two concerns.

## What to build next

Read [[04 - Parameters, Variables and Expressions]], which covers everything this chapter used inside `{{...}}`: parameters, outputs, aggregation over loops, expression tags and the `??` operator. Then [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]] for the per-step and per-task hooks and exit handlers that `executeStepGroup` and `executeDAGTask` wait for.

**Next:** [[04 - Parameters, Variables and Expressions]]
