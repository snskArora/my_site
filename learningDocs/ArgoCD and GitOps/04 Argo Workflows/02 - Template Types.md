#argocd #workflows #manifests #troubleshooting

# Template types

> [!abstract] What you will learn
> - The eight template types that do work (container, script, resource, container set, data, HTTP, plugin, suspend) and how each one is executed: in its own pod, in the shared agent pod, or with no pod at all.
> - How `outputs.result` is captured for container, script, data, HTTP and plugin templates, including the 256 kB limit and the rule that stdout is only captured when something references it.
> - How the resource template drives `kubectl`, waits on `successCondition` and `failureCondition`, and extracts output parameters, and what permissions it needs.
> - How the agent pod, the `WorkflowTaskSet` CRD and executor plugins work together for HTTP and plugin templates, and why HTTP templates have no request timeout unless you set one.
> - How suspend templates pause a workflow, resume on a timer or by hand, and collect human input.
> - The fields every template shares (inputs, outputs, timeouts, metadata, scheduling, sidecars, daemons) and which only apply to pod templates.

## The problem

Asha's release pipeline has steps that are not all "run a container". The first step computes a version string with a three-line Python snippet. Another creates a Kubernetes Job for a database migration and has to wait until the Job either succeeds or gives up. A smoke test is just an HTTP call against the staging service. Before production there must be a human approval, with a reason typed in. And the final notification goes to a chat system that the platform team has wrapped in a small plugin.

Running each of these as a full container with a hand-written wrapper would work, but it would cost a pod per HTTP call, need `kubectl` and polling loops in Asha's images, and leave the approval with nowhere to live. Argo Workflows has a template type for each case. [[01 - Workflow Concepts and Architecture]] listed them; this chapter takes each in turn: what it is for, which fields it has, how the controller and executor run it, and where it goes wrong.

## Three ways a template runs

The ten template types fall into three execution models. Steps and DAG templates are invocators and get their own chapter ([[03 - Steps and DAGs]]). The other eight split like this:

```mermaid
flowchart TD
    T["Template to execute"] --> Q{"GetType"}
    Q -->|"container, script,<br/>containerSet"| P1["Workflow pod<br/>init + wait + user containers"]
    Q -->|"resource, data"| P2["Workflow pod<br/>argoexec runs as main"]
    Q -->|"http, plugin"| A["WorkflowTaskSet entry<br/>run by the agent pod"]
    Q -->|"suspend"| N["No pod<br/>controller timer or manual resume"]
```

| Model | Types | Node type | What creates work |
|---|---|---|---|
| Pod per node, user image | `container`, `script`, `containerSet` | `Pod` (plus `Container` children for a container set) | `executeContainer`, `executeScript`, `executeContainerSet` call `createWorkflowPod` |
| Pod per node, executor image | `resource`, `data` | `Pod` | `executeResource`, `executeData` build a `main` container from the executor image that runs `argoexec resource <action>` or `argoexec data <json>` |
| Shared agent pod | `http`, `plugin` | `HTTP`, `Plugin` | `executeHTTPTemplate`, `executePluginTemplate` add the template to `woc.taskSet`; `taskSetReconciliation` writes the `WorkflowTaskSet` and creates the agent pod |
| No pod | `suspend` | `Suspend` | `executeSuspend` marks the node `Running` and requeues the workflow at the resume time |

`Template.IsPodType` in `pkg/apis/workflow/v1alpha1/workflow_types.go` is true for exactly the first two rows, and `Template.GetNodeType` returns `Pod` for all five of those types (or `Retry` if the template has a `retryStrategy`). The pod model itself, including the `init`, `wait` and `main` containers and the Beta init-less layout, is the subject of [[09 - Executors, the Pod Model and Security Context]].

## Container

The most common template. Its `container` field is a plain Kubernetes `Container` (`*apiv1.Container` in the `Template` struct), so everything you know about containers applies: `image`, `command`, `args`, `env`, `envFrom`, `resources`, `volumeMounts`, `securityContext`, `workingDir`.

```yaml
# not-validated: template fragment
- name: unit-test
  container:
    image: registry.example.com/build/golang:1.25
    command: [go, test, ./...]
    resources:
      requests: {cpu: "1", memory: 1Gi}
```

The container must be named `main` or left unnamed; the controller names it `main`. Validation (`validateLeaf` in `workflow/validate/validate.go`) rejects an empty `image` unless `templateDefaults.container.image` provides one ("templates.%s.container.image may not be empty"), and rejects volume mounts and input-artifact paths that collide on the same path.

**Result.** The executor exports the main container's standard output as `outputs.result`, which the next step reads as `{{steps.<name>.outputs.result}}` or `{{tasks.<name>.outputs.result}}`. Two details from the source matter:

- **It is only captured when referenced.** `includeScriptOutput` in `workflow/controller/operator.go` looks at the parent steps or DAG template and searches its JSON for `steps.<name>.outputs.result` or `tasks.<name>.outputs.result` (and the expression forms `steps['<name>'].outputs.result`). If nothing matches, the pod is created without result capture and the executor logs "No Script output reference in workflow. Capturing script output ignored" (`CaptureScriptResult` in `workflow/executor/executor.go`). A result referenced only from a different template, such as an exit handler, is therefore not captured; a reference in the parent template's own `outputs` block does count.
- **It is capped at 256 kB.** `CaptureScriptResult` trims a single trailing newline and, if the output is longer than 256 kB, keeps only the last 256 kB with the warning "Output is larger than the maximum allowed size of 256 kB, only the last 256 kB were saved". Use output parameters from files or artifacts for anything larger ([[04 - Parameters, Variables and Expressions]], [[05 - Artifacts and Artifact Repositories]]).

The container's exit code is exported as `outputs.exitCode`. A non-zero exit code makes the node `Failed`; a problem that is not the program's exit code (image pull failure, pod deleted, executor error) makes it `Error` ([[01 - Workflow Concepts and Architecture]]).

## Script

A `script` template is a container plus a `source` field. `ScriptTemplate` embeds `apiv1.Container` inline and adds `Source string`.

```yaml
# not-validated: template fragment
- name: version
  script:
    image: registry.example.com/build/python:3.13
    command: [python]
    source: |
      import datetime
      print(datetime.date.today().strftime("%Y.%m.%d"))
```

The walk-through describes the mechanism: the executor "creates a temporary file containing the script body and then passes the name of the temporary file as the final parameter to `command`". In the code, `executeScript` appends `common.ExecutorScriptSourcePath`, which is `/argo/staging/script`, to `args`, and the executor writes `source` to that path before starting the container. So `command` must be an interpreter that takes a file name as its last argument (`python`, `bash`, `node`, `sh`). If `source` is empty, the controller logs "'script.source' is empty, suggest change template into 'container'".

Results work exactly as for containers: captured only when referenced, capped at 256 kB.

## Resource

A `resource` template performs one `kubectl` action on one Kubernetes object, from inside a pod that runs as the workflow's service account. `ResourceTemplate` has these fields:

| Field | Meaning |
|---|---|
| `action` | One of `get`, `create`, `apply`, `delete`, `replace`, `patch` (enforced by the CRD enum and by `validateLeaf`) |
| `manifest` | The object, as a YAML string; parameters are substituted into it |
| `manifestFrom.artifact` | Alternatively, the name of an input artifact that holds the manifest; exactly one of `manifest` or `manifestFrom` for actions other than `get` and `delete` |
| `mergeStrategy` | For `patch`: `strategic` (default), `merge` or `json` |
| `setOwnerReference` | Adds a controller owner reference to the Workflow, so deleting the Workflow garbage-collects the object |
| `successCondition`, `failureCondition` | Label-selector-style expressions evaluated against the live object's JSON |
| `flags` | Extra arguments passed to `kubectl`, for example `--validate=false` |

How it runs, in order (`executeResource` in `operator.go`, `execResource` in `cmd/argoexec/commands/resource.go`, `workflow/executor/resource.go`):

1. If `setOwnerReference` is true, the controller parses the manifest and appends a controller reference to the Workflow before creating the pod.
2. The pod's `main` container uses the executor image and runs `argoexec resource <action>`. The controller locks it down by default with a minimal security context and a read-only root file system (`newExecContainer`). No `wait` container is added unless logs are archived (`createWorkflowPod`: "For resource templates we add one to collect logs").
3. `ExecResource` runs `kubectl <action> -f <manifest> -o json`. For `delete` it adds `--ignore-not-found` and asks for `-o name`. For `patch` it adds `--type <mergeStrategy>` and `--patch-file <manifest>`; with `json` patches, or with `flags` and a manifest that has no `kind`, it omits `-f`, so the target comes from `flags` (`kubectl patch <kind> <name> ...`). Transient errors are retried with the client-go default backoff.
4. For every action except `delete`, `WaitResource` polls the object every 5 seconds (`RESOURCE_STATE_CHECK_INTERVAL`) until a condition matches. The failure condition is checked first; if it matches, the step fails with "failure condition '...' evaluated true". The step succeeds when every requirement in the success condition matches. If the object disappears while it is being watched, the step fails ("The resource has been deleted while its status was still being checked"). With neither condition set, the step succeeds as soon as `kubectl` returns.
5. `SaveResourceParameters` fills output parameters that use `valueFrom.jsonPath` (runs `kubectl get -o jsonpath=...`) or `valueFrom.jqFilter` (gets JSON and applies the filter with gojq).

Conditions use Kubernetes label-selector syntax but are evaluated against JSON paths in the object (`gjsonLabels`): `status.succeeded > 0`, `status.phase in (Succeeded)`, comma-separated for AND. The walk-through example is `successCondition: status.succeeded > 0` and `failureCondition: status.failed > 3` for a Job.

Constraints worth knowing:

- `delete` does not support `successCondition`, `failureCondition` or outputs: "successCondition, failureCondition and outputs are not supported for delete action".
- A template manages one object. The walk-through says "either a `generateName` or `name` must be provided", and `ExecResource` fails with "Kind and name are both required but at least one of them is missing from the manifest" when `kubectl` returns no name.
- The docs warn that custom resources "cannot be patched with `strategic`", so use `merge` or `json` for CRs.
- Objects created this way "are independent of the workflow" unless you set `setOwnerReference`.
- The workflow's service account needs RBAC (Kubernetes role-based access control) for the action on that kind. This makes resource templates a privilege-escalation path if the service account is broad: anyone who can submit a Workflow with that service account can create, patch or delete what the account can ([[07 - Threat Model - Argo Workflows]]).

## Container set

A `containerSet` runs several containers in one pod, optionally ordered as a small graph. `ContainerSetTemplate` has `containers` (each a container plus `dependencies`), shared `volumeMounts` added to every container, and an inner `retryStrategy`.

The container-set page explains the trade-off. Containers in one pod share a node, so they can share an `emptyDir` instead of a PersistentVolumeClaim (PVC, a request for network storage) and avoid per-step pod start-up and per-step `init` and `wait` containers. But "The ContainerSet uses the sum total of all resource requests", every container starts with the pod, and the executor holds a container's process until its dependencies finish, so a waiting container still holds its requests. It is "suitable for running tens rather than hundreds of containers".

What the controller does (`executeContainerSet` in `workflow/controller/container_set_template.go`):

- creates one pod node of type `Pod` and one pod with all the containers,
- only after the pod was created, adds a child node of type `Container` per container, named `<node>.<container>`, and links them by `dependencies` (containers with no dependencies hang off the pod node).

Rules enforced by `ContainerSetTemplate.Validate` and `validateLeaf`:

- at least one container, valid unique names, no duplicate mount paths, dependencies must exist and must not form a cycle;
- if the template has input artifacts, output parameters or output artifacts, one container must be named `main` ("must have a container named \"main\" for input or output"), because "you can only load and save inputs and outputs from a container named `main`";
- container names `wait`, `supervisor` and the artifact-plugin sidecar prefix are reserved;
- the docs list two more caveats: no enhanced `depends` logic, and container sets "can only run container templates".

The inner `retryStrategy` (`retries`, `duration`) differs from template-level retries: "The Executor re-runs your `command` inside the same container if it fails", so the node tree does not change and logs are appended ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]).

## Data

A `data` template sources a list and transforms it, in a pod, without a user image. The docs describe it as deliberately "bare-bones". `Data` has:

- `source.artifactPaths`: an artifact location (for example an S3 bucket and key prefix); the executor lists the artifact paths under it. It is currently the only source.
- `transformation`: zero or more steps, each an `expression` in the expr language (the expression language used throughout Argo Workflows, [[04 - Parameters, Variables and Expressions]]), applied in order with the current list available as `data`.

`executeData` marshals the `data` block to JSON and runs `argoexec data <json>` as the pod's `main` container, with result capture always on and no `wait` container. The executor's `Data` function marshals the final list to JSON and stores it in `outputs.result` (`workflow/executor/data.go`). That makes the natural consumer a `withParam` loop: one step or task per file ([[03 - Steps and DAGs]]).

## HTTP

An `http` template makes one HTTP request, without a pod of its own. `HTTP` (`pkg/apis/workflow/v1alpha1/http_types.go`) has `method`, `url`, `headers` (each with `value` or `valueFrom.secretKeyRef`), `body` or `bodyFrom.bytes`, `timeoutSeconds`, `successCondition` and `insecureSkipVerify`.

How it runs:

1. `executeHTTPTemplate` creates a node of type `HTTP` in phase `Pending` and adds the template to the in-memory task set, keyed by node ID.
2. At the end of `operate`, `taskSetReconciliation` copies results from the existing `WorkflowTaskSet` status into the nodes, then creates or patches the `WorkflowTaskSet` named after the Workflow with the pending tasks in `spec.tasks` (`reconcileTaskSet`, `createTaskSet` in `workflow/controller/taskset.go`), and creates the agent pod if it does not exist (`reconcileAgentPod`).
3. The agent (`argoexec agent main`, `workflow/executor/agent.go`) watches its `WorkflowTaskSet`, feeds tasks to 16 workers by default (`ARGO_AGENT_TASK_WORKERS`), executes the request, and patches the results into `status.nodes` of the task set at most every `ARGO_AGENT_PATCH_RATE`, which defaults to the controller's requeue time (10 s).
4. The controller picks the results up on its next reconcile.

**Result and success.** The response body becomes `outputs.result` (no 256 kB truncation is applied on this path). Without a `successCondition`, the node succeeds for any 2xx status code and fails otherwise with "received non-2xx response code: <code>". With one, the expression is evaluated by `argoexpr.EvalBool` with `request.method`, `request.url`, `request.body`, `request.bodyBytes`, `request.headers`, `response.statusCode`, `response.body` and `response.headers` in scope; false fails the node with "successCondition '...' evaluated false".

> [!warning] No request timeout by default
> The `timeoutSeconds` field comment and the HTTP template page both say the default is 30 seconds. At v4.1.7 the agent only sets a context timeout when `timeoutSeconds` is set (`executeHTTPTemplate` in `workflow/executor/agent.go`), and otherwise sends the request with Go's `http.DefaultClient`, which has no timeout. A hanging server can therefore hold the node until the workflow's own deadline. Always set `timeoutSeconds`. The code wins over the docs here.

**Headers from Secrets.** `executeHTTPTemplateRequest` reads `valueFrom.secretKeyRef` with the agent's Kubernetes client at request time, so the service account the agent runs as needs `get` on that Secret. A `Host` header is applied as the request host, not as a header.

**Agent pod.** One per Workflow, named `<workflow>-<hash of "agent">-agent` (`getAgentPodName`), labelled `workflows.argoproj.io/component: agent` ("Allows you to identify agent pods and use a different NetworkPolicy on them"). It runs as the Workflow's `serviceAccountName`, with an `init` container that prepares the service-account token and a `main` container, plus one sidecar per executor plugin. Its resources are requests of 10m CPU and 64M memory and limits of 100m and 256M (`ARGO_AGENT_CPU_LIMIT`, `ARGO_AGENT_MEMORY_LIMIT`). It is deleted when the Workflow completes. The minimum agent Role (`manifests/quick-start/base/agent-role.yaml`) is `list` and `watch` on `workflowtasksets` and `patch` on `workflowtasksets/status`.

Because the agent pod is where outbound HTTP calls originate, its network policy decides what workflow authors can reach. Server-side request forgery (an attacker making a trusted component send requests to internal addresses) is the risk to model ([[07 - Threat Model - Argo Workflows]]).

## Plugin

A `plugin` template hands the template to an **executor plugin**: a small HTTP server that runs as a sidecar in the agent pod and implements `POST /api/v1/template.execute`. The template body is free-form JSON with exactly one key, the plugin's name (`Plugin.UnmarshalJSON` rejects anything else with "expected exactly one key").

```yaml
# not-validated: template fragment; needs an installed plugin named chat
- name: notify
  plugin:
    chat:
      channel: releases
      text: "{{workflow.name}} finished: {{workflow.status}}"
```

From `docs/executor_plugins.md` and `docs/plugins.md`:

- **Off by default.** `ARGO_EXECUTOR_PLUGINS=true` on the controller enables plugins installed in the cluster; `ARGO_WORKFLOW_LEVEL_EXECUTOR_PLUGINS=true` (v4.1) also allows plugin settings in the Workflow spec (`spec.executorPlugins`), which take precedence.
- **Installation.** You write a `plugin.yaml` describing the sidecar container (resources and security context are mandatory, "so no one can create an Executor Plugin that uses an unreasonable amount of memory, or run as root unless they deliberately do so"), run `argo executor-plugin build .`, and apply the generated ConfigMap. Plugins are "just ConfigMaps" labelled `workflows.argoproj.io/configmap-type=ExecutorPlugin`.
- **Discovery.** Loaded from the Workflow's namespace and from the installation namespace; a plugin in the Workflow's namespace wins on a name clash. That means a user who can create ConfigMaps in their namespace can add sidecars to their own agent pods.
- **Authentication.** The plugin should check that the `Authorization` header equals the token in `/var/run/argo/token`.
- **Protocol.** The plugin returns `{"node": {"phase": ..., "message": ..., "outputs": ...}}` to handle the template, `{}` to decline it, and 404 to say it does not implement that method (it is not called again in that workflow). It can return `Running` with a `requeue` duration for long tasks. Connection errors, timeouts and 503 are transient and retried; other 4xx and 5xx are fatal and fail the step.
- **Dispatch.** The agent offers the template to each plugin in turn until one returns a node (`executePluginTemplate`); if none does, the node fails with "no plugin executed the template".

v4.1 adds `disableAgentPodCreation` in the controller ConfigMap for setups where an external agent processes `WorkflowTaskSet`s. The config comment warns that with it set, "HTTP templates will not be reconciled and the controller will not attempt to create agent pods for them".

## Suspend

A `suspend` template pauses execution at that point. `SuspendTemplate` has one field, `duration`: "Must be a string. Default unit is seconds. Could also be a Duration, e.g.: "2m", "6h"". `suspend: {}` waits until resumed.

How it runs (`executeSuspend`): the node is created with type `Suspend` and marked `Running` (so a suspended workflow shows `Running`, see [[01 - Workflow Concepts and Architecture]]). With a duration, the controller requeues the workflow at `startedAt + duration`, or at the workflow deadline if that is earlier, and marks the node `Succeeded` with "auto resuming node" once the time has passed. No pod is created.

Resuming by hand: `argo resume <wf>` (or the UI or API) calls `ResumeWorkflow` in `workflow/util/util.go`, which clears `spec.suspend` and marks every active suspend node `Succeeded`, applying output-parameter defaults. With `--node-field-selector` it resumes only matching nodes. `argo stop` with a node selector marks a suspend node `Failed` instead.

**Collecting input.** A suspend template can declare output parameters with `valueFrom.supplied: {}`. A human then sets them before resuming, with `argo node set <wf> --output-parameter approve=YES --node-field-selector displayName=approval` or from the UI, which shows the template's input parameters (with `enum` as a dropdown) as the form ("Intermediate Parameters", v3.4 and later). If the node resumes on its timer without a value, `addRawOutputFields` falls back to the output's `valueFrom.default`, or the matching input parameter's `default`.

Do not confuse a suspend template (one node waits) with `spec.suspend: true` (the whole workflow stops starting new nodes).

## Fields every template shares

The `Template` struct carries fields beyond the type-specific block. Some apply everywhere, some only to templates that create pods.

| Field | Applies to | What it does | Covered in |
|---|---|---|---|
| `name` | All | The name steps and tasks refer to | |
| `inputs`, `outputs` | All | Parameters and artifacts in and out | [[04 - Parameters, Variables and Expressions]], [[05 - Artifacts and Artifact Repositories]] |
| `retryStrategy` | All | Retries; turns the node into a `Retry` node with attempt children | [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]] |
| `memoize`, `synchronization` | All | Cache results; take mutexes or semaphores | [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]], [[08 - Synchronization, Parallelism and Workflow Restrictions]] |
| `timeout` | Leaf templates (the CRD forbids it on steps and DAG) | Total node time from start, including time spent `Pending`. Enforced through the pod's `activeDeadlineSeconds` and by `checkTemplateTimeouts` while pending | |
| `pendingTimeout` | Leaf templates, v4.1 | Maximum time in `Pending`; "a pod that starts running just as the timeout expires may still be failed"; the pending pod is deleted | |
| `activeDeadlineSeconds` | Leaf templates ("only valid for leaf templates") | The pod's `activeDeadlineSeconds` | |
| `metadata` | Pod templates | Labels and annotations on the pod | |
| `nodeSelector`, `affinity`, `tolerations`, `schedulerName`, `priorityClassName` | Pod templates | Scheduling | |
| `serviceAccountName`, `automountServiceAccountToken`, `securityContext`, `podSpecPatch`, `podResources`, `resourceClaims` | Pod templates | Pod identity and pod spec overrides; `podResources` and `resourceClaims` are new in v4.1 | [[09 - Executors, the Pod Model and Security Context]] |
| `volumes`, `initContainers`, `sidecars` | Pod templates | Extra volumes and containers. When all main containers have exited (or one exits non-zero) the controller terminates the pod's remaining containers (`podHasContainerNeedingTermination`, `cleanUpPod`) | [[09 - Executors, the Pod Model and Security Context]] |
| `daemon` | Pod templates | The node counts as done once the pod is running and ready, and the pod is killed when the enclosing steps or DAG scope ends (`killDaemonedChildren`), "useful for starting up services to be tested" | |
| `archiveLocation` | Pod templates | Where logs and artifacts go | [[05 - Artifacts and Artifact Repositories]] |
| `parallelism`, `failFast` | Steps and DAG only (`validateLeaf` rejects `parallelism` on leaves) | Limit concurrent children | [[03 - Steps and DAGs]] |

## Example

Asha's release workflow, using seven template types in one spec. The steps wiring (`when`, references between steps) is explained in [[03 - Steps and DAGs]].

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: release-
  namespace: pipelines
spec:
  entrypoint: release
  serviceAccountName: release-runner
  templates:
    - name: release
      steps:
        - - name: version
            template: version
        - - name: migrate
            template: migrate
            arguments:
              parameters:
                - name: version
                  value: "{{steps.version.outputs.result}}"
          - name: inputs
            template: list-inputs
        - - name: smoke
            template: smoke
        - - name: approval
            template: approval
        - - name: build-notes
            template: build-notes
            when: "{{steps.approval.outputs.parameters.approve}} == YES"

    - name: version
      script:
        image: registry.example.com/build/python:3.13
        command: [python]
        source: |
          import datetime
          print(datetime.date.today().strftime("%Y.%m.%d"))

    - name: migrate
      inputs:
        parameters:
          - name: version
      resource:
        action: create
        setOwnerReference: true
        successCondition: status.succeeded > 0
        failureCondition: status.failed > 2
        manifest: |
          apiVersion: batch/v1
          kind: Job
          metadata:
            generateName: guestbook-migrate-
          spec:
            backoffLimit: 2
            template:
              spec:
                restartPolicy: Never
                containers:
                  - name: migrate
                    image: registry.example.com/guestbook/migrate:{{inputs.parameters.version}}
      outputs:
        parameters:
          - name: job-name
            valueFrom:
              jsonPath: "{.metadata.name}"

    - name: list-inputs
      data:
        source:
          artifactPaths:
            name: reports
            s3:
              bucket: guestbook-reports
              endpoint: s3.example.com
              key: incoming/
              accessKeySecret:
                name: reports-s3
                key: accesskey
              secretKeySecret:
                name: reports-s3
                key: secretkey
        transformation:
          - expression: 'filter(data, {# endsWith ".json"})'

    - name: smoke
      http:
        url: https://guestbook.staging.example.com/healthz
        method: GET
        timeoutSeconds: 10
        headers:
          - name: Authorization
            valueFrom:
              secretKeyRef:
                name: smoke-token
                key: header
        successCondition: 'response.statusCode == 200 && response.body contains "ok"'

    - name: approval
      inputs:
        parameters:
          - name: approve
            default: "NO"
            enum: ["YES", "NO"]
            description: Approve the production release
      suspend:
        duration: "24h"
      outputs:
        parameters:
          - name: approve
            valueFrom:
              supplied: {}

    - name: build-notes
      volumes:
        - name: work
          emptyDir: {}
      containerSet:
        volumeMounts:
          - name: work
            mountPath: /work
        containers:
          - name: fetch
            image: registry.example.com/build/git:2.47
            command: [sh, -c]
            args: ["git clone --depth 50 https://git.example.com/guestbook/app.git /work/src"]
          - name: main
            image: registry.example.com/build/notes:1.4
            command: [sh, -c]
            args: ["notes-gen /work/src > /work/notes.md"]
            dependencies: [fetch]
      outputs:
        parameters:
          - name: notes
            valueFrom:
              path: /work/notes.md
```

What happens at run time, by type:

- `version` (script): one pod; stdout is captured because the `migrate` step references `steps.version.outputs.result`.
- `migrate` (resource): one pod running `argoexec resource create`; the Job is owned by the Workflow; the step waits until `status.succeeded > 0` or fails at `status.failed > 2`; `job-name` comes from `kubectl get -o jsonpath`. `release-runner` needs `create`, `get` on Jobs.
- `inputs` (data): one pod running `argoexec data`; its `outputs.result` is a JSON list of `.json` keys under `incoming/`, ready for a `withParam` loop.
- `smoke` (HTTP): no pod of its own; the agent pod is created, makes the request with a 10 s timeout, reads the token from the `smoke-token` Secret (so `release-runner` needs `get` on it), and reports through the `WorkflowTaskSet`. `release-runner` also needs the agent Role.
- `approval` (suspend): no pod; the workflow waits up to 24 hours for `argo node set ... --output-parameter approve=YES` and `argo resume`, or resumes by itself with the default `NO`.
- `build-notes` (container set): one pod with `fetch` and `main`; the `notes` output is read from `main`'s file system path on the shared volume.

> [!info] Built from `docs/workflow-concepts.md`, `docs/walk-through/scripts-and-results.md`, `docs/walk-through/kubernetes-resources.md`, `docs/data-sourcing-and-transformation.md`, `docs/http-template.md`, `docs/intermediate-inputs.md` and `docs/container-set-template.md` at v4.1.7, and checked against the v4.1.7 full CRDs.

## Under the hood

The dispatch and the per-type paths, in the order the code runs at v4.1.7.

```mermaid
sequenceDiagram
    participant OP as executeTemplate
    participant API as Kubernetes API
    participant POD as Workflow pod
    participant TS as WorkflowTaskSet
    participant AG as Agent pod
    OP->>OP: resolve, merge templateDefaults, ProcessArgs
    OP->>OP: fulfilled? deadlines, parallelism, locks, memoize
    alt container, script, containerSet, resource, data
        OP->>API: createWorkflowPod
        API-->>POD: pod runs
        POD->>API: WorkflowTaskResult with outputs
    else http, plugin
        OP->>OP: woc.taskSet[nodeID] = template
        OP->>TS: reconcileTaskSet: copy results, write spec.tasks
        OP->>API: create agent pod if missing
        AG->>TS: watch tasks, patch status.nodes
    else suspend
        OP->>OP: mark Running, requeueAfter(resume time)
    end
```

**1. Dispatch.** `executeTemplate` (`workflow/controller/operator.go`) resolves the template, merges `templateDefaults`, substitutes arguments with `common.ProcessArgs`, returns at once if the node already finished (`handleNodeFulfilled`), and checks, in order, the 30 s per-reconcile deadline, the template's `timeout` and `pendingTimeout`, parallelism, synchronization locks, and the memoization cache. Then it switches on `processedTmpl.GetType()`; a template with no type is recorded as a `Skipped` node in phase `Error` with "Template '%s' missing specification".

**2. Pod templates.** Each `execute*` function creates the node in `Pending` if it does not exist and then calls `createWorkflowPod`. Pod creation is idempotent: the pod name is deterministic, so a reconcile that runs again finds the pod instead of creating a second one. A transient error or the controller's own pod-creation rate limit marks the node `Pending` with the error and requeues (`requeueIfTransientErr`). Differences per type:
- `executeContainer` copies `tmpl.Container` as the only user container.
- `executeScript` appends `/argo/staging/script` to `args`; for an existing node it returns early unless the node is still `Pending`.
- `executeResource` adds the owner reference if asked, then builds `main` from the executor image with command `argoexec resource <action>`.
- `executeData` marshals `tmpl.Data` and builds `main` with command `argoexec data <json>`, with `includeScriptOutput: true`.
- `executeContainerSet` passes all containers to `createWorkflowPod` and only then creates the `Container` child nodes and their edges, "which prevents creating many pending nodes that could never be scheduled".

**3. Outputs from pods.** When the pod's work is done, the executor (the `wait` container, or `argoexec` itself as `main` for resource and data templates) writes outputs into a `WorkflowTaskResult` named after the node. On the next reconcile `taskResultReconciliation` copies them into the node, and `podReconciliation` turns pod and container status into node phase (`assessNodeStatus`). A workflow is not marked complete while task results are still outstanding ([[01 - Workflow Concepts and Architecture]]).

**4. Agent templates.** `executeHTTPTemplate` and `executePluginTemplate` only record the template in `woc.taskSet` while the node is unfulfilled. Near the end of `operate`, `taskSetReconciliation` runs `reconcileTaskSet` (copy each `status.nodes[id]` from the task set into the workflow node: outputs, phase, message, `finishedAt`; save memoized outputs; then create or merge-patch `spec.tasks`) and `reconcileAgentPod` (create the agent pod unless `disableAgentPodCreation` is set). If agent pod creation fails permanently, every task-set node is marked `Error` with `create agent pod failed with reason:"..."`. When the workflow completes, `markWorkflowPhase` deletes the agent pod; the agent itself also stops when its task set is labelled completed or deleted.

**5. The agent.** `AgentExecutor.Agent` (`workflow/executor/agent.go`) watches the task set with a field selector on its name, queues every task, and a `patchWorker` batches responses into merge patches on `workflowtasksets/status`. `processTask` routes to `executeHTTPTemplate` or `executePluginTemplate`; a plugin reply in `Running` or `Pending` with a `requeue` duration puts the task back on the queue after that time.

**6. Suspend.** `executeSuspend` resolves enum inputs for the UI on first creation (`resolveInputFieldsForSuspendNode`), computes the resume time, requeues, and marks the node `Running`. Resumption happens either in `executeSuspend` itself when the duration has passed, or outside the controller through `ResumeWorkflow` or `argo node set`, which edit `status.nodes` directly; the next reconcile sees a `Succeeded` node and moves on.

**7. Validation at submit time.** `validateTemplateType` enforces one type per template; `validateLeaf` enforces the per-type rules quoted in each section above (image required, resource action and manifest rules, container set `main` rule, reserved container names, no `parallelism` on leaves); `Plugin.UnmarshalJSON` enforces the one-key rule. With the v4 full CRDs, the API server also enforces "template must have at most one template type", the resource `action` and `mergeStrategy` enums, and "only one of manifest or manifestFrom can be specified".

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `{{steps.x.outputs.result}}` is empty or unresolved when read from an exit handler or another template | Result capture is switched on only when the parent steps or DAG template references it | Reference it from the parent template, or write the value to a file and use an output parameter |
| Result ends abruptly, warning "Output is larger than the maximum allowed size of 256 kB" in the `wait` log | stdout above 256 kB; only the last 256 kB are kept | Use an output parameter from a file, or an artifact |
| Script step fails with "no such file" or the interpreter prints usage | `command` is not an interpreter that accepts a file path as the last argument, or `args` already ends with something else | Use `command: [python]`, `[bash]`, `[sh]`, `[node]`; remember `/argo/staging/script` is appended |
| Resource step fails with `forbidden` in its log | The workflow's service account lacks RBAC for that action and kind | Grant exactly that verb on that resource to the workflow's service account |
| Resource step hangs | Neither condition ever matches (for example `status.succeeded > 0` on a Job that is never scheduled) | Add a `failureCondition`, a `timeout` or `activeDeadlineSeconds` on the template |
| Patch of a custom resource fails | Default `mergeStrategy: strategic` does not work for CRs | Use `merge` or `json` |
| "successCondition, failureCondition and outputs are not supported for delete action" | Conditions or outputs on `action: delete` | Remove them; follow with a `get` step if you need to wait |
| Container set rejected: must have a container named "main" | Inputs or outputs on a container set with no `main` | Name the container that produces outputs `main`, and finish it last |
| Container set pod pending with huge requests | Requests are summed over all containers | Size requests so the sum covers the peak, as the container-set page shows |
| HTTP node never finishes | No `timeoutSeconds`, server never answers; the agent's default client has no timeout | Set `timeoutSeconds`; add a template `timeout` |
| HTTP or plugin nodes stay `Pending`, no agent pod | Agent pod cannot be created (service account missing, admission policy), or `disableAgentPodCreation: true` | Check controller logs for "Failed to create Agent pod", nodes may show `create agent pod failed with reason`; grant the agent Role |
| Agent logs show `forbidden` on `workflowtasksets/status` or on a Secret | The workflow's service account lacks the agent Role, or `get` on the header Secret | Bind the agent Role; grant `get` on that Secret only |
| Plugin template fails with "no plugin executed the template" | No installed plugin returned a node: plugins disabled, ConfigMap in the wrong namespace, plugin returned `{}` | Set `ARGO_EXECUTOR_PLUGINS=true`, check `kubectl get cm -l workflows.argoproj.io/configmap-type=ExecutorPlugin`, read the plugin sidecar log in the agent pod |
| Submission fails with "expected exactly one key" | A plugin block with zero or several top-level keys | One key, the plugin's name |
| Approval resumed with `NO` although nobody answered | Suspend `duration` expired and the default applied | Intended; drop `duration` to wait forever, or alert on long-suspended workflows |

## Debugging

- **Which model ran a node.** `argo get <wf>` shows node types: `Pod`, `HTTP`, `Plugin`, `Suspend`, `Container`. For pod nodes, the pod name is listed.
- **Pod templates.** `kubectl logs <pod> -c main` for user output; `kubectl logs <pod> -c wait` for output capture ("Capturing script output", "No Script output reference in workflow. Capturing script output ignored"). For resource templates, the `main` log has the `kubectl` progress: "Resource" with the full name, "Waiting for conditions", "success condition evaluated", "failure condition '...' evaluated true", "Saved output parameter".
- **Task results.** `kubectl -n pipelines get workflowtaskresults -l workflows.argoproj.io/workflow=<wf>` shows what each pod reported, until the workflow completes and the controller deletes them.
- **Agent.** `kubectl -n pipelines get workflowtaskset <wf> -o yaml` shows pending `spec.tasks` and reported `status.nodes`. The agent pod is `kubectl -n pipelines get pod -l workflows.argoproj.io/workflow=<wf>,workflows.argoproj.io/component=agent`; its `main` log shows "Starting Agent" with `taskWorkers` and `requeueTime`, and "TaskSet Event". Plugin logs are in the plugin's sidecar: `kubectl logs <agent-pod> -c <plugin-container>`.
- **Controller side.** "TaskSet Reconciliation", "Creating TaskSet", "Created Agent pod" or "Failed to create Agent pod"; for suspend, "node suspended" and "auto resuming node".
- **Suspended nodes.** `argo get <wf>` marks them; resume with `argo resume <wf>`, or a single node with `argo resume <wf> --node-field-selector displayName=approval`. Set an approval value with `argo node set <wf> --output-parameter approve=YES --node-field-selector displayName=approval`.
- **Lint.** `argo lint` catches type count, image, resource action and manifest, container set and plugin-shape errors before submission.

## When to use which template type

| Need | Template type | Why not the alternatives |
|---|---|---|
| Run a program from an image | `container` | |
| A few lines of code without building an image | `script` | A container with `sh -c` and an inline program works but is harder to read and quote |
| Create, patch or delete a Kubernetes object and wait for its state | `resource` | A container with `kubectl` needs its own polling loop and image; the resource template has conditions and outputs built in |
| Several short steps that share files and should not pay pod start-up each time | `containerSet` | A DAG of pods needs a PVC or artifacts to share files; but container sets sum requests, so avoid for long, lopsided steps |
| Turn a bucket listing into a list of work items | `data` | A script step needs credentials and SDKs in an image |
| Call an HTTP API, check the response | `http` | A curl container costs a pod per call; the agent shares one pod per workflow. Mind network policy and timeouts |
| Integrate an external system through a reusable component | `plugin` | Only if plugins are enabled and governed; otherwise a container template |
| Wait for a time or for a human | `suspend` | A `sleep` container holds a pod and cannot collect input |
| Run a dependent service for later steps | `container` with `daemon: true` | A sidecar lives only as long as one step |

## Sources

- `argo-workflows` `docs/workflow-concepts.md`, `docs/fields.md` at v4.1.7
- `argo-workflows` `docs/walk-through/scripts-and-results.md`, `docs/walk-through/kubernetes-resources.md`, `docs/walk-through/suspending.md`, `docs/walk-through/daemon-containers.md` at v4.1.7
- `argo-workflows` `docs/resource-template.md`, `docs/container-set-template.md`, `docs/data-sourcing-and-transformation.md`, `docs/http-template.md`, `docs/suspend-template.md`, `docs/intermediate-inputs.md` at v4.1.7
- `argo-workflows` `docs/plugins.md`, `docs/executor_plugins.md`, `docs/new-features.md` at v4.1.7
- `argo-workflows` `docs/cli/argo_node.md` at v4.1.7
- `argo-workflows` `workflow/controller/operator.go` at v4.1.7: `executeTemplate`, `executeContainer`, `executeScript`, `executeResource`, `executeData`, `executeSuspend`, `resolveInputFieldsForSuspendNode`, `addRawOutputFields`, `includeScriptOutput`, `hasOutputResultRef`, `checkTemplateTimeouts`, `requeueIfTransientErr`
- `argo-workflows` `workflow/controller/container_set_template.go`, `http_template.go`, `plugin_template.go`, `taskset.go`, `agent.go` at v4.1.7
- `argo-workflows` `workflow/controller/workflowpod.go` at v4.1.7: auxiliary container rule, `newExecContainer`
- `argo-workflows` `workflow/executor/executor.go` at v4.1.7: `CaptureScriptResult`
- `argo-workflows` `workflow/executor/resource.go` at v4.1.7: `ExecResource`, `getKubectlArguments`, `WaitResource`, `matchConditions`, `SaveResourceParameters`
- `argo-workflows` `cmd/argoexec/commands/resource.go`, `cmd/argoexec/commands/data.go`, `cmd/argoexec/commands/agent.go`, `cmd/argoexec/executor/init.go` at v4.1.7
- `argo-workflows` `workflow/executor/data.go`, `workflow/executor/agent.go` at v4.1.7
- `argo-workflows` `workflow/util/util.go` at v4.1.7: `ResumeWorkflow`, `StopWorkflow`
- `argo-workflows` `workflow/validate/validate.go` at v4.1.7: `validateTemplateType`, `validateLeaf`, `validateNonLeaf`
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go`, `container_set_template_types.go`, `http_types.go`, `plugin_types.go`, `data_types.go` at v4.1.7
- `argo-workflows` `workflow/common/common.go`, `config/config.go` at v4.1.7: `ExecutorScriptSourcePath`, agent environment variables, `DisableAgentPodCreation`
- `argo-workflows` `manifests/quick-start/base/agent-role.yaml` at v4.1.7
- Go standard library `net/http`: `Client.Timeout` zero means no timeout, `http.DefaultClient` is a zero `Client`

## Key takeaways

- Eight template types do work. Container, script and container set run the user's images in a workflow pod; resource and data run `argoexec` as the pod's `main`; HTTP and plugin run in one shared agent pod per workflow; suspend runs nowhere.
- `outputs.result` is stdout (or the HTTP body, the data list, the plugin's result). For pods it is captured only when the parent template references it, and capped at the last 256 kB.
- A script template appends `/argo/staging/script` to `args`; `command` must be an interpreter.
- A resource template is `kubectl` plus a 5-second polling loop over label-selector-style conditions on the object's JSON, running as the workflow's service account. That service account's RBAC is the real limit on what workflows can do.
- Container sets save pod start-up and share an `emptyDir`, but sum all resource requests and need a `main` container for inputs and outputs.
- HTTP and plugin templates communicate through the `WorkflowTaskSet`. The agent runs as the workflow's service account and needs its own small Role. Set `timeoutSeconds`: there is no default request timeout in the code.
- Suspend templates wait for a duration or a resume, and can collect human input through `valueFrom.supplied` outputs.

## Common misconceptions

- **"Every step is a pod."** HTTP and plugin steps share the agent pod; suspend, steps and DAG nodes have no pod.
- **"`outputs.result` is always available."** Only when referenced from the parent template, and only the last 256 kB.
- **"The resource template uses the controller's permissions."** It runs `kubectl` in a pod as the workflow's service account.
- **"HTTP templates time out after 30 seconds by default."** The docs say so; the v4.1.7 agent sets no timeout unless `timeoutSeconds` is set.
- **"A container set is a cheaper DAG."** It saves pod start-up, but all containers start together and the pod requests the sum of their resources for its whole life.
- **"Plugins are installed by the platform team only."** Plugins are ConfigMaps discovered in the workflow's namespace too, so anyone who can create ConfigMaps there can add sidecars to their agent pods, once plugins are enabled.
- **"Suspending a template suspends the workflow."** It suspends that branch; other parallel branches keep running. `spec.suspend` is what stops the whole workflow from starting new nodes.

## Self-check questions

1. Which template types produce a node of type `Pod`, and which of them run the user's image versus the executor image as `main`?
2. A DAG task `gen` prints a JSON list that an output parameter of the DAG template itself reads with `{{tasks.gen.outputs.result}}` in `spec.templates[main].outputs`. Nothing else references it. Is the result captured? Explain using `includeScriptOutput`.
3. Describe exactly what `kubectl` command a resource template with `action: patch`, `mergeStrategy: json` and `flags: [deployment, guestbook]` runs, and why `-f` is omitted.
4. A resource template creates a Job with `successCondition: status.succeeded > 0` and `failureCondition: status.failed > 2`. The Job is deleted by someone halfway through. What happens to the step?
5. Why does an HTTP template's node stay `Pending` while its agent pod is running, and what has to happen for it to move to `Succeeded`?
6. An approval suspend template has `duration: "1h"` and an output parameter `approve` with `valueFrom.supplied: {}` and an input parameter `approve` with `default: "NO"`. Nobody responds. What value does `{{steps.approval.outputs.parameters.approve}}` have afterwards, and which function decides it?
7. Why must a container set with output parameters include a container named `main`?

> [!success]- Answers
> 1. Container, script, container set, resource and data. Container, script and container set run the user's images (container set also creates `Container` child nodes). Resource and data run the executor image as `main` with `argoexec resource <action>` and `argoexec data <json>`.
> 2. Yes. `includeScriptOutput` finds the parent template through the node's `boundaryID` (here the DAG template `main`), and `hasOutputResultRef` marshals that whole template, including its `outputs` block, and searches it for `tasks.gen.outputs.result`. The reference in `main`'s outputs matches, so stdout is captured. Had the only reference been in a different template, such as an exit handler, nothing in `main` would match and stdout would not be captured.
> 3. `kubectl patch --type json --patch-file <manifest> deployment guestbook -o json`. For `json` patches `getKubectlArguments` sets `appendFileFlag = false`, because a JSON patch is a list of operations without `kind` and `name`, so the target must come from the flags.
> 4. `checkResourceState` gets a NotFound error and returns the non-retryable error "The resource has been deleted while its status was still being checked. Will not be retried", so `WaitResource` fails and the step fails.
> 5. The controller only records the task in the `WorkflowTaskSet`; the agent executes it and patches the result into the task set's `status.nodes`, batched at most every `ARGO_AGENT_PATCH_RATE` (default 10 s). On the controller's next reconcile, `reconcileTaskSet` copies phase, message and outputs into the workflow node.
> 6. `NO`. When the duration expires, `executeSuspend` resumes the node and output defaults apply; `addRawOutputFields` gives a `supplied` output without its own `valueFrom.default` the default of the matching input parameter (`NO`).
> 7. The docs say inputs and outputs can only be loaded and saved from a container named `main`, and `validateLeaf` rejects a container set with input artifacts, output parameters or output artifacts but no `main` container.

## Exercises

1. Read `getKubectlArguments` in `workflow/executor/resource.go` and write down the exact `kubectl` argument list for each of the six actions, with and without `flags`.
2. Read `reconcileTaskSet` and `createTaskSet` in `workflow/controller/taskset.go` and draw the sequence of objects and patches for a workflow with two parallel HTTP steps, from the first reconcile to both nodes succeeding.
3. Take a pipeline you know that uses `curl` containers or `kubectl` containers and rewrite two of its steps as HTTP and resource templates. List the RBAC and network policy changes the rewrite needs.
4. Design a container set for a build that compiles (2 CPU, 5 minutes), runs tests (1 CPU, 10 minutes) and packages (0.5 CPU, 1 minute) sequentially. Choose resource requests per the container-set page and argue whether a container set or three pods is cheaper.
5. Write a `successCondition` for an HTTP template that succeeds only if the status is 200 and the JSON body contains `"ready": true`, and explain what happens when the server returns 503.
6. Optional, on your own test cluster: run a script template whose stdout is not referenced anywhere, then reference it from the next step, and compare the `wait` container logs.

## What changed in your mental model?

Before: a template is "a container to run", and everything else is decoration. After: a template's type decides who executes it. The controller creates a pod for container-like and resource-like work, records a task for the shared agent for HTTP and plugin work, or just sets a timer for a suspend. Outputs come back through task results or the task set, never through the pod writing the workflow. That explains where to look for logs, which service account needs which permission, and why some steps cost a pod and others do not.

## Can you explain this to a teammate?

A teammate replaced every `curl` step in their pipeline with HTTP templates and now the pipeline hangs on one step forever. In two minutes, explain how HTTP templates run in the agent pod, why there is no default request timeout at v4.1.7 even though the docs say 30 seconds, and what they should change.

## Red-team this design

> The platform team enables executor plugins cluster-wide so teams can write their own integrations. To make resource templates "just work", every team's workflows run as a service account bound to `edit` in its namespace. HTTP templates are used for all API calls, including to the internal admin API at `http://admin.internal`, with bearer tokens in `headers[].value`. Approvals use suspend templates without a duration. Agent pods share the default network policy of the namespace.

What can go wrong?

> [!success]- Discussion
> - **Plugins discovered from the workflow namespace:** any user who can create ConfigMaps in a namespace can register a plugin whose sidecar runs in their agent pods with the workflow's service account. Decide whether that is acceptable, restrict ConfigMap creation, or keep plugins disabled and offer approved integrations as WorkflowTemplates.
> - **`edit` for every workflow:** every step, including third-party images, can create pods, read Secrets and change Deployments in the namespace. Use per-workflow service accounts with only the verbs on the kinds their resource templates touch, plus the executor and agent Roles.
> - **Tokens in `headers[].value`:** they are stored in the Workflow spec, visible to anyone who can read Workflows, archived with the workflow, and shown in the UI. Use `valueFrom.secretKeyRef`, and grant the agent `get` on exactly that Secret.
> - **HTTP to internal admin APIs without timeouts:** a slow admin API holds nodes forever; set `timeoutSeconds` and a template `timeout`.
> - **Agent pods on the default network policy:** every workflow author can make the agent call any internal address the namespace can reach, a ready-made request-forgery path. Use the `workflows.argoproj.io/component: agent` label to give agent pods a strict egress policy.
> - **Approvals without a duration:** suspended workflows wait forever, hold synchronization locks and parallelism slots, and are easy to forget. Add a duration with a safe default (`NO`) and alert on long-suspended workflows.

## Common interview and system-design question

*"Your pipeline engine needs to support steps that run containers, call HTTP APIs, manage Kubernetes objects and wait for human approval. How would you execute each kind, and what are the security consequences?"* A strong answer separates execution models: a pod per container step for isolation; a shared, per-run agent for cheap HTTP calls and plugins, communicating with the controller through a separate status object rather than the run itself; a `kubectl`-style executor in a pod for Kubernetes objects, running as the run's own identity so that RBAC bounds what the pipeline can change; and a controller-side timer plus an API to resume for approvals, with input collected as supplied outputs. It covers output capture limits, idempotent pod creation through deterministic names, timeouts on every external call, and the security edges: the run's service account is the blast radius, the agent is a request-forgery path that needs egress policy, secrets belong in Secret references, and user-installable plugins mean user-controlled sidecars. Strong candidates mention that Argo Workflows implements exactly these models and that its HTTP path has no default timeout at v4.1.7.

## What to build next

Read [[03 - Steps and DAGs]], which shows how steps and DAG templates call these templates, pass their results along, and decide what runs when. Then [[04 - Parameters, Variables and Expressions]] for everything that goes into `inputs`, `outputs` and the `{{...}}` syntax used throughout this chapter.

**Next:** [[03 - Steps and DAGs]]
