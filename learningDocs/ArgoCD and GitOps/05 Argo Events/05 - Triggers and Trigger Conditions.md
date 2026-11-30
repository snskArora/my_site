#argocd #events #manifests #troubleshooting

# Triggers and trigger conditions

> [!abstract] What you will learn
> - What a trigger is, the fourteen trigger types at v1.9.11, and how the Sensor executes one: fetch the resource, apply parameters, execute, apply the policy.
> - How `conditions` combine dependencies, which events are used when a condition finally holds, where half-satisfied state lives, and how `conditionsReset` clears it.
> - The Argo Workflow trigger (which shells out to the bundled `argo` CLI) and the Kubernetes object trigger (create, update, patch, delete), and when to use which.
> - Parameterization: template-level versus resource-level parameters, `contextKey`, `dataKey`, Sprig templates, defaults, `useRawData` and the append and prepend operations.
> - Trigger sources: inline, resource, ConfigMap, file, URL, S3 and Git, and what each one costs.
> - Policies, retries, rate limits, `atLeastOnce` and dead-letter triggers, including the code fact that retries do nothing unless `atLeastOnce` is true.
> - How to make triggered actions idempotent and how to debug a trigger that did not fire or fired twice.

## The problem

Asha's filtered CI Sensor from [[04 - Sensors, Dependencies and Filters]] now starts the right builds. The next requests are harder. Security wants deployments to start only after both a push to `main` and a passing image scan for that push. Ravi wants a failed submission to be retried and, if it still fails, to page someone instead of disappearing. The Git server sometimes retries webhooks, and nobody wants two deployments of the same commit. And the build Workflow needs the commit SHA, the pusher and the repository URL, copied from the event into the right fields.

All of these are about the second half of a Sensor: what happens after an event passes its filters. A trigger answers three questions. When does it fire (conditions)? What does it create or call, filled in from which event fields (the template, its source and its parameters)? And what counts as success, and what happens on failure (policy, retries, rate limits, `atLeastOnce`, dead-letter trigger)? Each answer has defaults that are easy to misread, and two of them (retries without `atLeastOnce`, and HTTP triggers without a status policy) silently report success when the action failed.

## Anatomy of a trigger

A trigger is an entry in `spec.triggers`. Its fields at v1.9.11 (`Trigger` and `TriggerTemplate` in `pkg/apis/events/v1alpha1/sensor_types.go`):

| Field | Purpose |
|---|---|
| `template.name` | Required and unique within the Sensor. Used in logs, metrics, durable consumer names and the rate limiter. |
| `template.conditions` | Boolean expression over dependency names. Empty means all dependencies joined with `&&`. |
| `template.conditionsReset` | Cron schedules that clear half-satisfied conditions. |
| `template.<type>` | Exactly one trigger type (see below). |
| `parameters` | Template-level parameters: rewrite the trigger template itself from event data. |
| `policy` | How to decide that the action succeeded: `k8s` (resource labels) or `status` (HTTP-style status codes). |
| `retryStrategy` | Backoff for retrying a failed execution. |
| `rateLimit` | Maximum executions per second, minute or hour. |
| `atLeastOnce` | Execute synchronously and acknowledge the event only afterwards. |
| `dlqTrigger` | A second trigger executed after retries are exhausted. |

### The fourteen trigger types

`TriggerTemplate` has one field per type, and `GetTrigger` (`pkg/sensors/trigger.go`) picks the implementation by checking them in a fixed order.

| Template field | What it does | Service account needed |
|---|---|---|
| `k8s` | Create, update, patch or delete any Kubernetes object | Yes, RBAC for the object |
| `argoWorkflow` | Run an `argo` CLI operation: submit, submit-from, resubmit, resume, retry, suspend, terminate, stop | Yes, RBAC on Workflows |
| `http` | Send an HTTP request | No |
| `awsLambda` | Invoke an AWS Lambda function | No (AWS credentials or role) |
| `azureEventHubs`, `azureServiceBus` | Send to Azure messaging | No |
| `kafka`, `pulsar`, `nats` | Produce a message | No |
| `slack`, `email` | Send a notification | No |
| `openWhisk` | Invoke an Apache OpenWhisk action | No |
| `custom` | Call your own gRPC trigger server | No |
| `log` | Log the event (for debugging) | No |

The service-account column follows `docs/service-accounts.md`, which says a Sensor service account "is only needed when a `k8s` trigger or `argoWorkflow` trigger is defined".

> [!warning] One type per trigger, but nothing enforces it
> Validation checks each type that is set but never checks that exactly one is set. If a template sets both `k8s` and `http`, `GetTrigger` returns the first match in its order (`k8s`, `argoWorkflow`, `http`, `awsLambda`, `azureEventHubs`, `azureServiceBus`, `kafka`, `pulsar`, `nats`, `slack`, `openWhisk`, `custom`, `log`, `email`) and the other is silently ignored. A template with no type passes validation and fails at runtime with "could not find an implementation".

### How the Sensor executes a trigger

```mermaid
sequenceDiagram
    participant TC as Trigger connection
    participant A as actionFunc (listener.go)
    participant R as triggerWithRateLimit
    participant O as triggerOne
    participant I as Trigger implementation
    TC->>A: events map (dependency name to event)
    A->>A: DoWithRetry(retryStrategy)
    A->>R: triggerActions (sync if atLeastOnce, else goroutine)
    R->>R: rate limiter Take()
    R->>O: triggerOne
    O->>O: ApplyTemplateParameters (template-level parameters)
    O->>I: GetTrigger, FetchResource (source)
    O->>I: ApplyResourceParameters (resource-level parameters)
    O->>I: Execute (create, CLI, HTTP request ...)
    O->>I: ApplyPolicy (labels or status)
    O-->>R: error or nil, metrics
    A->>A: on final error: dlqTrigger
```

Every implementation provides the same five methods (`Trigger` interface in `trigger.go`): `GetTriggerType`, `FetchResource`, `ApplyResourceParameters`, `Execute` and `ApplyPolicy`. `triggerOne` calls them in that order and records `argo_events_action_duration_milliseconds`; `triggerWithRateLimit` records `argo_events_action_triggered_total` on success and `argo_events_action_failed_total` on any error.

## Trigger conditions

`docs/sensors/trigger-conditions.md` describes `conditions` as "a boolean expression containing dependency names" with the operators `&&` and `||`, and parentheses for grouping. Without `conditions`, the default is "`&&` logic of all the defined dependencies".

```yaml
# not-validated: fragment showing three triggers over the same dependencies
triggers:
  - template:
      name: on-push
      conditions: "push"
  - template:
      name: on-push-and-scan
      conditions: "push && scan-passed"
  - template:
      name: on-any-source-and-scan
      conditions: "(push || manual) && scan-passed"
```

### What the code does with the expression

`getDependencyExpression` (`pkg/sensors/listener.go`) translates the expression with the `expr` library so that names with hyphens survive, then each trigger goroutine parses it with govaluate and checks that every variable is a dependency of this Sensor. A name that is not a dependency logs "Dependency expression and dependency list do not match, ... is not found" and **that trigger's goroutine returns**: the trigger never subscribes and never fires, while the Sensor's status still says everything is fine, because the controller does not validate `conditions`.

On JetStream (`JetstreamTriggerConn.processDependency`), the trigger connection then decides per event:

- **The expression contains no `&`** (only names and `||`): the connection fires the trigger with just this one event, every time. `requiresANDLogic` is computed once as `strings.Contains(dependencyExpression, "&")`.
- **The expression contains `&&`**: the connection loads the events already saved for this trigger from the Sensor's key-value bucket, marks those dependencies and the current one as true, all others false, and evaluates the expression. If it is true, the trigger fires with the saved events plus the current one, and every saved key for this trigger is deleted. If it is false, the current event is saved under `<trigger>/<dependency>`, replacing any earlier event for that dependency.

```mermaid
flowchart TB
    E["Event passed filters for dependency d"] --> Q{"expression contains &&?"}
    Q -->|"no"| F1["Fire with {d: event}"]
    Q -->|"yes"| L["Load saved events for this trigger from KV"]
    L --> V["Evaluate: saved deps and d true, others false"]
    V -->|"true"| F2["Fire with saved events plus this one, then delete all saved keys"]
    V -->|"false"| S["Save event under trigger/d (overwrites older one)"]
```

Three consequences:

- **Latest event wins.** The doc's example: with `A && B`, if `A` receives `a1` to `a10` before `B` receives `b1`, then "`a10` and `b1` will be used to execute the trigger, and `a1` - `a9` will be dropped". Each new event for a waiting dependency overwrites the saved one.
- **Half-satisfied state survives restarts on JetStream.** It lives in the key-value bucket, not in memory ([[02 - The EventBus]]). On NATS Streaming it is in memory and is lost on restart; on Kafka it travels through the Sensor's trigger topic.
- **No correlation.** The condition does not check that the push and the scan are about the same commit. `push && scan-passed` fires on the latest push and the latest scan, whatever they refer to. If correlation matters, check it in the action (the Workflow compares the two SHAs and stops if they differ) or put both facts in one event upstream.

### Parameters from dependencies that did not fire

With `(push || manual) && scan-passed`, a firing may include `push` or `manual` but not both. `ResolveParamValue` (`pkg/sensors/triggers/params.go`) returns no value for a parameter whose dependency is missing from the firing, and the parameter is skipped, leaving the template's original value in place. That is documented in the code comment: "This is not an error and may happen with || conditions." Give such parameters a `value` default if the template's own value is not acceptable.

### Conditions reset

A half-satisfied `A && B` can wait forever. The doc's example: `A` and `B` are daily events; one day `B` is missing, and "it ends up with today's `A` and tomorrow's `B` triggering an action". `conditionsReset` clears the saved events on a schedule:

```yaml
# not-validated: fragment of a trigger template
conditions: "nightly-export && nightly-scan"
conditionsReset:
  - byTime:
      cron: "59 23 * * *"
      timezone: Europe/Berlin
```

The cron format has five fields (minute, hour, day of month, month, day of week); validation parses it with exactly that parser and loads the timezone (`validateTriggerTemplate`). In the pod, `listenEvents` starts a cron job per entry that sends on a reset channel; the JetStream connection then deletes all saved keys for the trigger. When the Sensor starts, it also computes the most recent past reset time (`PrevCronTime`) and deletes saved events older than that, so a reset that was due while the Sensor was down is still honoured.

## The Argo Workflow trigger

The `argoWorkflow` trigger runs Argo Workflows operations. Its fields are `source` (where the Workflow manifest comes from), `operation`, `parameters` (resource-level) and `args` (extra CLI arguments).

| `operation` | What the code runs | Needs |
|---|---|---|
| `submit` | Writes the parameterised object to a temp file and runs `argo -n <ns> submit <file>`, then lists Workflows by the labels it added | `metadata.name` or `metadata.generateName` |
| `submit-from` | `argo -n <ns> submit --from <kind>/<name>`, where kind is `cronwf` for a CronWorkflow or `workflowtemplate` for a WorkflowTemplate; any other kind fails with "invalid kind" | `metadata.name` of the template |
| `resubmit`, `resume`, `retry`, `suspend`, `terminate`, `stop` | `argo -n <ns> <operation> <name>`, then gets the Workflow | `metadata.name` |

Facts from `pkg/sensors/triggers/argo-workflow/argo-workflow.go` that change how you use it:

- **It runs the `argo` CLI.** `Execute` builds an `exec.Command("argo", ...)`. The Argo Events image ships that binary: the Dockerfile at v1.9.11 downloads the Argo Workflows CLI `v3.7.9` (`ENV ARGO_VERSION=v3.7.9`) into `/usr/local/bin/argo`. The CLI talks to the Kubernetes API with the Sensor pod's service account; no Argo Server is involved.
- **Operation is required by validation even though `Execute` defaults it.** `Execute` treats an empty operation as `submit`, but `validateArgoWorkflowTrigger` rejects anything outside the eight operations, including empty, with "unknown operation type". Always set it.
- **Namespace.** The Workflow's `metadata.namespace`, else the Sensor's namespace. A parameter that writes `metadata.namespace` from event data lets the event choose the namespace, limited only by the service account's RBAC.
- **Labels.** For `submit`, the trigger adds `events.argoproj.io/sensor`, `events.argoproj.io/trigger` and `events.argoproj.io/action-timestamp` (milliseconds) to the Workflow, and uses them to find the Workflow it just created.
- **`args` are appended verbatim** to the CLI command line, for example `["--serviceaccount", "ci-runner"]` or `["-p", "env=staging"]`. No shell is involved, so there is no shell injection, but a template-level parameter that writes event data into `args` lets the event add CLI flags. Do not parameterise `args` from events.
- **Parameters for `submit-from`.** The fetched object is only used for its kind and name; resource parameters have nothing to write into. Pass Workflow parameters with `args` (`-p name=value`) or use `submit` with a `workflowTemplateRef`, which takes `spec.arguments` from the parameterised object. The latter is what the docs recommend for an existing WorkflowTemplate.

> [!question] Verify against current documentation
> Two things the sources at the pinned tags do not settle. First, whether the bundled CLI `v3.7.9` is fully compatible with an Argo Workflows `v4.1.7` controller: no Argo Events or Argo Workflows document at those tags states it. Second, the exact RBAC the CLI needs for each operation: `docs/service-accounts.md` lists `create` and `list` on `workflows.argoproj.io` for submit and `update` and `get` for resubmit, retry, resume or suspend, and does not mention `submit-from` (which also has to read the WorkflowTemplate or CronWorkflow), `terminate` or `stop`. Test the service account with `kubectl auth can-i` before relying on it.

Prefer `submit` with a `workflowTemplateRef` to a full inline Workflow: the steps stay in a WorkflowTemplate managed in Git ([[06 - WorkflowTemplates and CronWorkflows]]), the Sensor only chooses when to run it and with which arguments ([[04 - Parameters, Variables and Expressions]]), and Workflow-level guards such as [[08 - Synchronization, Parallelism and Workflow Restrictions]] still apply.

## The Kubernetes object trigger

The `k8s` trigger handles any Kubernetes object, including custom resources such as Workflows, through the dynamic client (`pkg/sensors/triggers/standard-k8s/standard-k8s.go`).

| `operation` | Behaviour in `Execute` |
|---|---|
| `create` (default when empty) | Adds the labels `events.argoproj.io/sensor`, `events.argoproj.io/trigger` and `events.argoproj.io/action-timestamp`, then creates the object |
| `update` | Gets the live object; if it does not exist, creates the new one. Otherwise merges the new object onto the live one with mergo (`WithOverride`) and calls Update |
| `patch` | Gets the live object; if it does not exist, creates the new one. Otherwise sends the whole parameterised object as the patch body with `patchStrategy` (default `application/merge-patch+json`) |
| `delete` | Gets the live object; if it does not exist, logs "object not found, nothing to delete..." and succeeds. Otherwise deletes it |

- **`liveObject: true`** applies only with `operation: update`: `FetchResource` reads the current object from the cluster (by the source's name and namespace) instead of using the source as written, so parameters are applied on top of live state.
- **Namespace.** Taken from the object, else the Sensor's namespace; `namespaces` and `nodes` are treated as cluster-scoped and get no namespace. As with Workflows, the namespace is whatever the parameterised object says, limited by RBAC.
- **Kind to resource.** `GetGroupVersionResource` lower-cases and pluralises the kind (with an exception for `EventBus`). Kinds with irregular plurals that the namer does not handle will not resolve.
- **`update` and `patch` create when absent.** A trigger meant to modify an existing object will create it if the name is wrong or it was deleted.

For Workflows, the `k8s` trigger with `operation: create` is the other way to start a run: it creates the Workflow object directly, with no CLI involved, and the Workflow controller picks it up. Many of the repository's examples (`examples/sensors/webhook.yaml`, `transform.yaml`) do exactly that.

## Parameterization

Parameters copy values from the events of a firing into the trigger. There are two levels, and both use the same `TriggerParameter` type.

| Level | Field | What `dest` points into | Applied by |
|---|---|---|---|
| Resource | `template.k8s.parameters`, `template.argoWorkflow.parameters`, `template.http.parameters`, and the `parameters` of the other types | The fetched resource (the Workflow or object), or the type's own spec for HTTP and messaging triggers | `ApplyResourceParameters` |
| Template | `triggers[].parameters` | The trigger template itself, serialised as JSON (for example `k8s.source.git.filePath` or `http.url`) | `ApplyTemplateParameters`, before the source is fetched |

Payload-style triggers (`http`, `kafka`, `nats`, `slack` and others) also have `payload`, a list of parameters that builds the request or message body with `ConstructPayload`. For HTTP, a payload parameter with an empty `dest` makes that value the entire body (`validateTriggerParameterForHTTP` allows it).

### Resolving a value

`ResolveParamValue` (`params.go`) resolves `src` in this order:

1. If the dependency is not in this firing: return `value` if set, else nothing (the parameter is skipped).
2. If none of `contextKey`, `contextTemplate`, `dataKey`, `dataTemplate` is set: return `value` if set, else the whole event (context and data) as a JSON string.
3. Select the part: context for `contextKey`/`contextTemplate`, data for `dataKey`/`dataTemplate`. If both a context and a data selector are set, data wins (the tutorial: "the `dataKey` takes the precedence"). Data must be valid JSON, or YAML when the event's content type says so.
4. Try the template first (`dataTemplate` or `contextTemplate`, Go template with Sprig, the selected part available as `.Input`); an empty or `<no value>` result counts as failure.
5. Then the key (`dataKey` or `contextKey`, a GJSON path).
6. Then the default `value`. If nothing worked, the trigger fails with "unable to resolve '<dependency>' parameter value".

### Writing the value

`ApplyParams` writes the value at `dest` with sjson (the write counterpart of GJSON, using the same dotted paths, so `spec.arguments.parameters.0.value` addresses the first Workflow parameter's value).

- **Type.** By default the value is written as a JSON string, whatever its type in the event. With `useRawData: true` and a non-string value (an object, array, number, boolean or null), the raw JSON is written instead, so you can inject a whole block or a real number. The tutorial: "When `useRawData` is set to true, a number, boolean, json or string parameter may be resolved."
- **`operation`.** Empty or `overwrite` replaces the value. `append` writes the existing value followed by the new one; `prepend` writes the new value followed by the existing one. Both force the result to a string. The tutorial's example prepends `hey!!` to `hello world`, giving `hey!!hello world`.

> [!danger] Parameters are where event data becomes cluster state
> A parameter copies data that the event sender controls into an object the Sensor's service account creates. Copy scalars into narrow fields (a parameter value, a label), never into fields that change what runs or where: `metadata.namespace`, `spec.serviceAccountName`, container `image`, `command`, `args`, or whole blocks with `useRawData`. Template-level parameters are more dangerous still: the parameterization tutorial demonstrates an event whose body supplies the `dataKey` and `dest` of another parameter, which hands the event sender the choice of what to write and where. Treat template-level parameters fed from events as a design smell. [[06 - Argo Events Security and Service Accounts]] and [[08 - Threat Model - Argo Events Webhooks]] go further.

## Trigger sources

`source` (an `ArtifactLocation`) says where `k8s` and `argoWorkflow` triggers get the manifest. `FetchArtifact` (`pkg/sensors/artifacts/store.go`) reads it with `DefaultBackoff` (5 tries) on every execution and parses it as YAML.

| Source | Reads | Notes from the code |
|---|---|---|
| `resource` | The object embedded in the Sensor | The usual choice; reviewed with the Sensor |
| `inline` | A YAML string embedded in the Sensor | Same as `resource`, as a string |
| `configmap` | A ConfigMap key | Read from the volume the controller mounts for every referenced ConfigMap, not from the API |
| `file` | A file path inside the Sensor pod | Any path the pod can read, including mounted Secrets |
| `url` | `GET` on a URL, first 512 KiB | TLS verification is **off** unless `verifyCert: true` (`InsecureSkipVerify := !VerifyCert` in `url.go`) |
| `s3` | An object in an S3-compatible bucket | Access and secret keys from Secrets |
| `git` | A file in a Git repository, cloned into the pod | SSH key, basic auth or GitHub App credentials; `insecureIgnoreHostKey` disables SSH host key checks; the final file may not be a symlink |

Remote sources split the reviewable definition of "what the trigger creates" away from the Sensor: whoever can push to the repository, bucket or URL can change it without touching the Sensor. The Git source's symlink check is the fix for GHSA-qpgx-64h2-gc3c (CVE-2022-25856, path traversal in the Git trigger source, fixed in v1.7.1). Prefer `resource` or `inline`, or a `workflowTemplateRef` to a Git-managed WorkflowTemplate, which gives the same separation with Argo CD's review and drift detection in front of it.

## Success, failure and retries

### Policies

A policy decides whether an execution succeeded after it returned.

- **`policy.k8s`** (for `k8s` and `argoWorkflow`): `ResourceLabels.ApplyPolicy` (`pkg/sensors/policy/resource-labels.go`) polls the created object with exponential backoff until all listed `labels` match. If the backoff runs out, the result depends on `errorOnBackoffTimeout`: true makes the execution fail ("failed to determine status of the triggered resource. setting trigger state as failed"), false (the default) treats it as success. Without `backoff`, `DefaultBackoff` applies: 5 checks starting at 1 second, factor 1, jitter 1, so roughly 5 to 10 seconds in total.
- **`policy.status`** (for `http`, `awsLambda`, `openWhisk`): `StatusPolicy.ApplyPolicy` fails unless the response status is in `allow`.

For Workflows, the label to wait for is `workflows.argoproj.io/phase: Succeeded`, as the k8s trigger doc shows. The policy tutorial suggests `workflows.argoproj.io/completed: 'true'`, but the Workflow controller sets `completed` to `true` for failed Workflows too (`workflow/controller/operator.go` in `argo-workflows` at v4.1.7 sets both labels), so it only tells you the Workflow finished. A Workflow that runs longer than the backoff always times out, which with the default `errorOnBackoffTimeout: false` counts as success. Policies suit short actions; for pipelines, let the Workflow report its own result.

> [!warning] An HTTP trigger without a status policy always succeeds
> `HTTPTrigger.Execute` returns the response without looking at the status code, and `ApplyPolicy` does nothing when `policy.status.allow` is empty. A `500` or a `403` from the target is recorded as a successful action. Always set `policy.status.allow` on HTTP triggers.

### Retries and `atLeastOnce`

`retryStrategy` is a `Backoff`: `steps` (attempts, default 5 when the struct is present but `steps` is 0), `duration` (initial wait), `factor` (multiplier, default 1.0) and `jitter` (default 1). Without `retryStrategy`, `actionFunc` uses `{Steps: 1}`: one attempt, no retry.

> [!danger] `retryStrategy` does nothing unless `atLeastOnce: true`
> `triggerActions` in `listener.go` runs the trigger in a new goroutine and returns `nil` immediately when `atLeastOnce` is false (the default). The retry loop around it sees that `nil` and stops after the first "attempt", whatever `retryStrategy` says. The code comment says it directly: "Fire-and-forget triggers (AtLeastOnce=false) do not go through the caller's DoWithRetry loop". The more-about-sensors doc presents `retryStrategy` without mentioning this; the code wins. Set `atLeastOnce: true` on every trigger that has a `retryStrategy`.

> [!warning] An integer `duration` is nanoseconds
> `Convert2WaitBackoff` (`pkg/shared/util/retry.go`) treats an integer as a `time.Duration`, which is nanoseconds: `duration: 2` waits two nanoseconds. Write durations as strings (`"2s"`, `"1m"`). The k8s trigger doc's own example says "Duration is the duration in nanoseconds" and uses `1000000000` for one second.

`atLeastOnce: true` changes when the event is acknowledged. The trigger runs synchronously inside the message-processing goroutine, so on JetStream the message is acknowledged only after the trigger (with its retries, its policy and any dead-letter trigger) has finished. If the pod dies mid-execution, JetStream redelivers the event to the next leader. The cost is throughput: one trigger's events are processed strictly one after another, and a slow policy holds up every following event for that trigger. Note also that the acknowledgement happens even when the trigger finally fails: `atLeastOnce` protects against crashes, not against failures.

On a NATS Streaming bus the Sensor logs "ignoring atLeastOnce when using NATS". At v1.9.11 that loop in `pkg/sensors/cmd/start.go` modifies a copy of each trigger, so the flag is not actually cleared and the trigger still runs synchronously; NATS Streaming is legacy, so this matters only for old installations.

### Dead-letter triggers

`dlqTrigger` is a complete trigger executed when the main trigger fails after its retries. `validateDlqTrigger` requires `atLeastOnce: true` on both the trigger and the dead-letter trigger ("to use dlqTrigger, trigger.atLeastOnce must be set to true"), and the doc notes it is "only available for the top level trigger". The dead-letter trigger has its own `retryStrategy` (one attempt if unset). Failures of both increment `argo_events_action_retries_failed_total`. Use it to record what was lost: post the event to an alerting endpoint, a Kafka topic or a ticket system.

### Rate limits

`rateLimit` (`unit`: `Second`, `Minute` or `Hour`, default `Second`; `requestsPerUnit`) creates a `go.uber.org/ratelimit` limiter per trigger name when the Sensor starts (`initRateLimiter`), and every execution calls `Take()`, which blocks until the next slot. Without `rateLimit` the limiter is unlimited. Where the waiting happens depends on `atLeastOnce`:

- With `atLeastOnce: true`, `Take()` blocks the message-processing goroutine, so a burst stays in the bus as unacknowledged backlog (and `InProgress` heartbeats keep it from being redelivered).
- With `atLeastOnce: false`, each event has already been acknowledged and spawns a goroutine that waits in `Take()`. A burst becomes an in-memory queue inside the pod, lost if the pod restarts.

## Idempotency

Retries, redeliveries, webhook retries and two triggers on the same dependency all lead to the same action running more than once. The trigger cannot prevent that, but the action can make the second run harmless:

- **Deterministic names.** Set `metadata.name` from the event (for example `ci-` plus the first 12 characters of the commit SHA) instead of `generateName`. The second `create` or `submit` fails with "already exists", which is a harmless failure. Pair it with a dead-letter trigger only if "already exists" is filtered out downstream, or it will page on every duplicate.
- **Idempotent operations.** `patch` and `update` converge to the same state when repeated; `create` with `generateName` does not.
- **Guards in the Workflow.** A first step that checks whether the commit was already built (a marker object, an artifact, a Git tag) and exits early.

## Example

Asha's deploy gate: a deployment Workflow runs only when both a push to `main` and a passing scan have arrived, at most twice a minute, with retries and a dead-letter notification. The scanner posts to a second webhook event `scan-passed` on the same EventSource.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Sensor
metadata:
  name: deploy-gate
  namespace: argo-events
spec:
  template:
    serviceAccountName: deploy-gate-submitter
  dependencies:
    - name: push
      eventSourceName: git-push
      eventName: push
      filters:
        data:
          - path: body.ref
            type: string
            value:
              - "^refs/heads/main$"
    - name: scan-passed
      eventSourceName: git-push
      eventName: scan
      filters:
        data:
          - path: body.result
            type: string
            value:
              - "^passed$"
  triggers:
    - template:
        name: deploy
        conditions: "push && scan-passed"
        conditionsReset:
          - byTime:
              cron: "0 2 * * *"
              timezone: Europe/Berlin
        argoWorkflow:
          operation: submit
          source:
            resource:
              apiVersion: argoproj.io/v1alpha1
              kind: Workflow
              metadata:
                name: deploy-placeholder
              spec:
                workflowTemplateRef:
                  name: deploy
                arguments:
                  parameters:
                    - name: revision
                      value: unknown
                    - name: scanned-revision
                      value: unknown
          parameters:
            - src:
                dependencyName: push
                dataTemplate: "deploy-{{ .Input.body.after | trunc 12 }}"
              dest: metadata.name
            - src:
                dependencyName: push
                dataKey: body.after
              dest: spec.arguments.parameters.0.value
            - src:
                dependencyName: scan-passed
                dataKey: body.revision
              dest: spec.arguments.parameters.1.value
      atLeastOnce: true
      retryStrategy:
        steps: 3
        duration: "5s"
        factor: 2
        jitter: 0.1
      rateLimit:
        unit: Minute
        requestsPerUnit: 2
      dlqTrigger:
        template:
          name: deploy-failed
          http:
            url: https://alerts.example.com/hooks/argo-events
            method: POST
            payload:
              - src:
                  dependencyName: push
                  dataKey: body.after
                dest: revision
              - src:
                  dependencyName: push
                  value: deploy-gate
                dest: sensor
        policy:
          status:
            allow:
              - 200
              - 202
        atLeastOnce: true
        retryStrategy:
          steps: 5
          duration: "10s"
          factor: 2
```

What each piece does:

- **Conditions.** `push && scan-passed` contains `&&`, so each passing event is saved in the `deploy-gate` key-value bucket until the other arrives. Whichever arrives second fires the trigger with both, then both keys are cleared. The reset at 02:00 Berlin time drops a push or scan that waited all day without its partner.
- **Correlation in the Workflow.** The trigger passes both the pushed SHA and the scanned SHA. The `deploy` WorkflowTemplate's first step compares them and stops if they differ, because the condition itself does not correlate.
- **Idempotency.** `metadata.name` is `deploy-` plus 12 characters of the SHA, so a duplicate firing for the same commit fails with "already exists" instead of deploying twice.
- **Retries and dead letter.** `atLeastOnce: true` makes the three retries real (5 s, then 10 s, plus up to 10% jitter) and holds the acknowledgement until done. After the third failure the HTTP dead-letter trigger posts the SHA to the alerting endpoint, retried up to five times, and its status policy makes a non-2xx response count as a failure.
- **Rate limit.** At most two deployments a minute; with `atLeastOnce` the backlog waits in the bus.
- **Service account.** `deploy-gate-submitter` needs to create and list Workflows in `argo-events` and nothing else ([[06 - Argo Events Security and Service Accounts]]).

> [!info] Built from
> `argo-events` `docs/sensors/trigger-conditions.md`, `docs/sensors/more-about-sensors-and-triggers.md`, `docs/sensors/triggers/argo-workflow.md`, `docs/tutorials/02-parameterization.md`, `examples/sensors/trigger-with-atleast-once-semantics.yaml` and `examples/sensors/sensor-to-existing-workflow-template.yaml` at v1.9.11, with retry, policy and condition behaviour read from `pkg/sensors/listener.go`, `pkg/sensors/policy/` and `pkg/eventbus/jetstream/sensor/trigger_conn.go`; field names checked against `api/jsonschema/schema.json` at v1.9.11.

## Under the hood

The trigger path at v1.9.11, continuing from the filter step in [[04 - Sensors, Dependencies and Filters]].

1. **`pkg/reconciler/sensor/validate.go`, `validateTriggers`.** At least one trigger, unique names. `validateTrigger` checks the template (name set, each `conditionsReset` has `byTime` with a parseable five-field cron and loadable timezone, and each type that is set passes its own check), the policy, the template-level parameters (`src`, `src.dependencyName` and `dest` required, `operation` one of empty, `append`, `overwrite`, `prepend`) and the dead-letter rules. Not checked: that exactly one type is set, and that `conditions` names real dependencies.
2. **`pkg/sensors/listener.go`, `listenEvents`.** Per trigger: `InitSensorMetrics`, `initRateLimiter`, `getDependencyExpression`, govaluate parse, dependency lookup, `ebDriver.Connect`. `actionFunc` wraps `triggerActions` in `DoWithRetry` with the trigger's `retryStrategy` (or one step), and on final failure logs "failed to trigger actions", increments `action_retries_failed_total` and runs the `dlqTrigger` with its own retry strategy. If `conditionsReset` is set, a cron job per entry feeds the reset channel and `PrevCronTime` sets the initial reset time.
3. **`triggerActions`.** Converts the CloudEvents to `v1alpha1.Event`, then calls `triggerWithRateLimit` synchronously if `atLeastOnce`, else in a goroutine that logs "Failed to execute a trigger" and increments `action_retries_failed_total` on error.
4. **`triggerWithRateLimit`.** `rl.Take()`, then `triggerOne`; on error logs "Failed to execute a trigger" with `triggeredBy` and `triggeredByEvents` and increments `action_failed_total`, else increments `action_triggered_total`.
5. **`triggerOne`.** `ApplyTemplateParameters` (marshal the template to JSON, `ApplyParams`, unmarshal), `GetTrigger`, `FetchResource`, `ApplyResourceParameters`, `Execute`, `ApplyPolicy`, then logs "Successfully processed trigger '<name>'" with `triggeredBy` and `triggeredByEvents`.
6. **`pkg/sensors/triggers/params.go`.** `ApplyParams` resolves each parameter with `ResolveParamValue`, applies the operation, and writes with `sjson.SetBytes` or `sjson.SetRawBytes`. `ConstructPayload` builds payload bodies the same way, starting from an empty document.
7. **`pkg/sensors/artifacts/store.go`, `FetchArtifact`.** Picks the reader for the source, reads with `DefaultBackoff`, unmarshals YAML into an `unstructured.Unstructured`.
8. **Type implementations.** `argo-workflow.go` `Execute` builds and runs the CLI command; `standard-k8s.go` `Execute` runs the dynamic-client operation; `http.go` `Execute` builds the request (method default `POST`, headers, dynamic headers, secure headers and basic auth read from mounted volumes, client timeout default 60 seconds or `timeout` seconds).
9. **`pkg/sensors/policy`.** `ResourceLabels.ApplyPolicy` polls labels with `wait.ExponentialBackoff`; the trigger maps a backoff timeout to failure only with `errorOnBackoffTimeout`. `StatusPolicy.ApplyPolicy` compares the status code.
10. **`pkg/eventbus/jetstream/sensor/trigger_conn.go`.** `processDependency` evaluates the condition and calls `action`; `clearAllDependencies` and `clearDependencyIfExistsBeforeTime` implement the resets.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A trigger never fires; Sensor status all true; log "Dependency expression and dependency list do not match" | `conditions` names a dependency that does not exist (typo) | Fix the name; the controller does not validate `conditions` |
| `TriggersProvided` false, "unknown operation type" on an `argoWorkflow` trigger | `operation` left empty | Set `operation: submit` (or another operation) explicitly |
| A trigger configured with both `k8s` and `http` only creates the object | First type in `GetTrigger` order wins | One type per trigger; use two triggers |
| `retryStrategy` set but a failure is never retried | `atLeastOnce` is false, so the retry loop sees immediate success | Set `atLeastOnce: true` |
| Retries happen instantly | Integer `duration` interpreted as nanoseconds | Use `"5s"` style strings |
| HTTP target returns 500 but `action_triggered_total` increases | No `policy.status` | Add `policy.status.allow` |
| A long Workflow is reported successful while it is still running or after it failed | Label policy timed out with `errorOnBackoffTimeout: false`, or it waited for `completed` instead of `phase: Succeeded` | Use the phase label and `errorOnBackoffTimeout: true`, or do not use a label policy for long runs |
| `A && B` fires with a push from yesterday and today's scan | Half-satisfied state persisted; latest event per dependency wins | `conditionsReset`, and correlate inside the action |
| `A && B` never fires after a Sensor edit although both events arrived | The edit changed the trigger's `conditions` or a dependency, so its saved state and consumers were purged | Resend the events after a rollout |
| A parameter keeps its placeholder value | Its dependency was not part of this firing (`||` conditions), or the key does not exist and a default `value` is set | Add a default, check the key against a real event |
| "unable to resolve 'push' parameter value" | Key and template both failed, no default | Fix the path or add `value` |
| Workflow parameter receives `"42"` instead of `42`, or a JSON block arrives as an escaped string | Values are written as strings unless `useRawData: true` | Set `useRawData` for non-string values |
| `update` or `patch` trigger created a new object | Live object not found, so the code creates it | Check the name and namespace in the source and parameters |
| The same commit deployed twice | Webhook retry or redelivery; `generateName` used | Deterministic names, idempotent steps |
| Events pile up in memory during a burst, lost on restart | `rateLimit` without `atLeastOnce` | Add `atLeastOnce: true` so the backlog stays in the bus |

## Debugging

- **Is the trigger alive?** Sensor logs at start: "Dependency expression for trigger deploy: push&&scan-passed" or the translated form, then "started subscribing to events for trigger deploy with client connection ...". If the first line is followed by "Dependency expression and dependency list do not match", that trigger is dead until the Sensor is fixed.
- **Is it waiting on a condition?** With `LOG_LEVEL=debug`: "Current state of dependencies: map[push:true scan-passed:false]" (info) and "dependency expression false: ..." (debug). The key-value bucket named after the Sensor has a key `deploy/push` while it waits.
- **Did it fire?** "Triggering actions after receiving dependency scan-passed" (info) from the connection, then "Successfully processed trigger 'deploy'" with `triggeredBy` and `triggeredByEvents` (event IDs), or "Failed to execute a trigger" with the error.
- **Retries and dead letters.** "failed to trigger actions, ..." (warn) after retries are exhausted, then "failed to trigger dlqTrigger, ..." (error) if the dead-letter trigger failed too.
- **Argo Workflow trigger.** The CLI's own output goes to the Sensor pod's stdout and stderr, interleaved with the Sensor logs. Errors appear as "failed to execute submit command for workflow ...". Find created Workflows with `kubectl -n argo-events get workflows -l events.argoproj.io/sensor=deploy-gate,events.argoproj.io/trigger=deploy`.
- **Kubernetes object trigger.** "creating the object...", "updating the object...", "patching the object...", "object not found, creating the object...", "deleting the object...". Find created objects by the same two labels.
- **RBAC.** `kubectl auth can-i create workflows.argoproj.io -n argo-events --as system:serviceaccount:argo-events:deploy-gate-submitter`.
- **Metrics** per `sensor_name` and `trigger_name` on port 7777: `argo_events_action_triggered_total`, `argo_events_action_failed_total` (every failed attempt), `argo_events_action_retries_failed_total` (final failures, and dead-letter failures under the dead-letter trigger's name), `argo_events_action_duration_milliseconds`. Alert on `action_retries_failed_total` increasing.

## When to use which trigger and option

| Need | Choose | Why |
|---|---|---|
| Start a pipeline defined in Git | `argoWorkflow` `submit` with `workflowTemplateRef`, or `k8s` `create` of a Workflow with `workflowTemplateRef` | Steps stay in a reviewed WorkflowTemplate; the event only chooses when and with which arguments |
| Start, suspend, resume, retry or stop existing Workflows | `argoWorkflow` with the matching operation | Only this trigger has those operations |
| Create or change arbitrary Kubernetes objects | `k8s` | Generic; but prefer changing Git and letting Argo CD apply ([[01 - Event-Driven Architecture with Argo Events]]) |
| Ask Argo CD to sync or refresh | `http` to the Argo CD API, with a status policy | Keeps Git and the Application as the source of truth |
| Notify people | `slack` or `email`, or `http` to an alerting system | Built in |
| Wait for several events | `conditions` with `&&`, plus `conditionsReset` | State survives restarts on JetStream; correlation still belongs in the action |
| Survive pod crashes without losing a firing | `atLeastOnce: true` | Acknowledges only after execution |
| Retry transient failures | `retryStrategy` with string durations, plus `atLeastOnce: true` | Without `atLeastOnce` the retry loop never retries |
| Record what could not be done | `dlqTrigger` | Runs after retries are exhausted |
| Protect a downstream system from bursts | `rateLimit` with `atLeastOnce: true` | Backlog stays in the bus, not in pod memory |
| Know whether a short action really succeeded | `policy.status` for HTTP-style triggers, `policy.k8s` with `errorOnBackoffTimeout: true` for objects that finish quickly | Without a policy many failures look like successes |

## Sources

- `argo-events` `docs/sensors/trigger-conditions.md`, `docs/sensors/more-about-sensors-and-triggers.md` at v1.9.11
- `argo-events` `docs/sensors/triggers/argo-workflow.md`, `docs/sensors/triggers/k8s-object-trigger.md` at v1.9.11
- `argo-events` `docs/tutorials/02-parameterization.md`, `03-trigger-sources.md`, `07-policy.md`, `docs/service-accounts.md` at v1.9.11
- `argo-events` `examples/sensors/trigger-with-atleast-once-semantics.yaml`, `sensor-to-existing-workflow-template.yaml`, `trigger-with-policy.yaml`, `webhook.yaml` at v1.9.11
- `argo-events` `Dockerfile` (`ARGO_VERSION`) at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/sensor_types.go` (`Trigger`, `TriggerTemplate`, `ArgoWorkflowTrigger`, `StandardK8STrigger`, `TriggerParameter`, `TriggerParameterSource`, `TriggerPolicy`, `RateLimit`, `ConditionsResetCriteria`, `ArtifactLocation`, `URLArtifact`, `GitArtifact`), `const.go` (`TriggerType`) at v1.9.11
- `argo-events` `pkg/reconciler/sensor/validate.go` (`validateTriggers`, `validateTrigger`, `validateTriggerTemplate`, `validateArgoWorkflowTrigger`, `validateK8STrigger`, `validateHTTPTrigger`, `validateTriggerParameter`, `validateTriggerParameterForHTTP`, `validateDlqTrigger`) at v1.9.11
- `argo-events` `pkg/sensors/listener.go` (`initRateLimiter`, `listenEvents`, `triggerActions`, `triggerWithRateLimit`, `triggerOne`, `getDependencyExpression`), `pkg/sensors/trigger.go` (`Trigger`, `GetTrigger`), `pkg/sensors/cmd/start.go` at v1.9.11
- `argo-events` `pkg/sensors/triggers/params.go` (`ConstructPayload`, `ApplyTemplateParameters`, `ApplyResourceParameters`, `ApplyParams`, `ResolveParamValue`), `pkg/sensors/triggers/fetch.go`, `pkg/sensors/triggers/triggers.go` (`GetGroupVersionResource`) at v1.9.11
- `argo-events` `pkg/sensors/triggers/argo-workflow/argo-workflow.go`, `pkg/sensors/triggers/standard-k8s/standard-k8s.go`, `pkg/sensors/triggers/http/http.go` at v1.9.11
- `argo-events` `pkg/sensors/policy/resource-labels.go`, `pkg/sensors/policy/status.go` at v1.9.11
- `argo-events` `pkg/sensors/artifacts/store.go`, `url.go`, `git.go`, `configmap.go`, `file.go`, `resource.go` at v1.9.11
- `argo-events` `pkg/eventbus/jetstream/sensor/trigger_conn.go` (`processDependency`, `clearAllDependencies`, `clearDependencyIfExistsBeforeTime`) at v1.9.11
- `argo-events` `pkg/shared/util/retry.go` (`DefaultBackoff`, `Convert2WaitBackoff`, `DoWithRetry`) at v1.9.11
- `argo-workflows` `workflow/common/common.go` (`LabelKeyCompleted`, `LabelKeyPhase`), `workflow/controller/operator.go` at v4.1.7
- GitHub security advisory GHSA-qpgx-64h2-gc3c (CVE-2022-25856), https://github.com/argoproj/argo-events/security/advisories/GHSA-qpgx-64h2-gc3c (read 2026-11-30)
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the example)

## Key takeaways

- A trigger runs as: template parameters, fetch the source, resource parameters, execute, policy. Each step's error counts as a failed action.
- `conditions` without `&&` fire on every event; with `&&` the Sensor saves the latest event per dependency in the key-value bucket and fires when the expression holds, then clears. There is no correlation between the events.
- A typo in `conditions` disables that trigger silently; the controller does not check it.
- The `argoWorkflow` trigger shells out to the bundled `argo` CLI (`v3.7.9` in the v1.9.11 image) with the Sensor's service account; its `operation` must be set. The `k8s` trigger uses the dynamic client and creates when an `update` or `patch` target is missing.
- Parameters resolve template, then key, then default; values are strings unless `useRawData`; data wins over context. Parameters are where untrusted event data enters cluster state, so keep `dest` narrow.
- `retryStrategy` only works with `atLeastOnce: true`; integer durations are nanoseconds; HTTP triggers need a status policy; label policies treat a timeout as success unless `errorOnBackoffTimeout`.
- Make actions idempotent with deterministic names, because retries, redeliveries and webhook retries all repeat them.

## Common misconceptions

- **"Adding `retryStrategy` makes a trigger retry."** Only with `atLeastOnce: true`.
- **"`push && scan` means a push and its scan."** It means the latest push and the latest scan.
- **"An HTTP trigger fails when the server returns an error status."** Only if `policy.status.allow` is set.
- **"`workflows.argoproj.io/completed: 'true'` means the Workflow succeeded."** Failed Workflows are completed too; use `workflows.argoproj.io/phase: Succeeded`.
- **"`atLeastOnce` guarantees the action succeeds eventually."** It guarantees the event is not acknowledged before the trigger finished; a final failure is still acknowledged.
- **"The `argoWorkflow` trigger goes through the Argo Server."** It runs the `argo` CLI inside the Sensor pod against the Kubernetes API.
- **"`operation: update` fails if the object is missing."** It creates the object.

## Self-check questions

1. A trigger has `conditions: "push || manual"`. A push and a manual event arrive one second apart. How many times does the trigger fire, and with which events?
2. With `conditions: "push && scan"`, three pushes arrive, then one scan. Which push is used, and what happens to the other two?
3. Why does a trigger with `retryStrategy: {steps: 5, duration: "10s"}` and no `atLeastOnce` never retry a failed Workflow submission?
4. What does `duration: 30` mean in a `retryStrategy`, and how should it be written?
5. An `argoWorkflow` trigger has no `operation`. What happens and where?
6. A parameter has both `contextKey: type` and `dataKey: body.kind`. Which value is used, and what if `body.kind` does not exist and `value` is not set?
7. Why can an HTTP trigger report success for every call while the target system rejects all of them?
8. Name two ways a burst of 1,000 events behaves differently under `rateLimit` with and without `atLeastOnce`.

> [!success]- Answers
> 1. Twice. The expression contains no `&`, so `requiresANDLogic` is false and each event fires the trigger alone: once with `{push}`, once with `{manual}`.
> 2. The third (latest) push. Each push overwrote the saved `<trigger>/push` key, so when the scan arrives the trigger fires with the third push and the scan, and the earlier pushes are gone. The doc's `a1`–`a10` example describes the same behaviour.
> 3. Without `atLeastOnce`, `triggerActions` starts the execution in a goroutine and returns `nil` at once. `DoWithRetry` sees success on the first attempt and stops; the real error is only logged and counted by the goroutine.
> 4. Thirty nanoseconds: an integer is converted with `time.Duration(...)`. Write `duration: "30s"`.
> 5. `validateArgoWorkflowTrigger` rejects it with "unknown operation type", so the Sensor's `TriggersProvided` condition becomes false and the reconcile stops before it creates or updates the Sensor's Deployment. The default to `submit` in `Execute` is never reached.
> 6. Data wins: `ResolveParamValue` selects the data part when a data selector is set. If `body.kind` does not exist and there is no `value`, resolution fails with "unable to resolve '<dependency>' parameter value" and the trigger execution fails.
> 7. `HTTPTrigger.Execute` returns the response without checking its status, and `ApplyPolicy` does nothing without `policy.status.allow`. Only a transport error (connection refused, timeout) makes the execution fail.
> 8. With `atLeastOnce: true`, each event is processed synchronously and waits in `Take()` before being acknowledged, so the backlog stays in the bus and survives a pod restart. Without it, every event is acknowledged immediately and spawns a goroutine that waits in `Take()`, so the backlog is held in pod memory (1,000 goroutines) and is lost if the pod restarts.

## Exercises

1. Read `processDependency` in `pkg/eventbus/jetstream/sensor/trigger_conn.go` and trace `conditions: "(a || b) && c"` for the event sequence `a1, b1, c1, c2, a2`. For each event, write the key-value state and whether the trigger fires, and with which events.
2. Read `ResolveParamValue` in `pkg/sensors/triggers/params.go`. Predict the written value for each of these against a webhook event whose body is `{"n": 3, "tags": ["x"]}`: `dataKey: body.n`; `dataKey: body.n` with `useRawData: true`; `dataKey: body.tags`; `dataKey: body.tags` with `useRawData: true`; `dataTemplate: "{{ .Input.body.missing }}"` with `value: none`.
3. Design a Sensor that resumes a suspended approval Workflow when an approver clicks a link that posts to a webhook. Decide the operation, how the Workflow name gets into the trigger safely, and what stops someone else from resuming it.
4. Rewrite the deploy-gate example to use a `k8s` trigger that creates the Workflow instead of the `argoWorkflow` trigger. List what changes in RBAC, labels and failure behaviour.
5. For a trigger in your own environment, write down what happens on: a target outage of ten minutes, a Sensor pod crash during execution, a duplicate webhook, and a burst of 500 events. Then adjust `atLeastOnce`, `retryStrategy`, `rateLimit`, `policy` and naming until every case is acceptable.

## What changed in your mental model?

Before: a trigger is "create this Workflow when the event comes", with optional retries. After: a trigger is a small state machine and an execution pipeline. Its conditions keep the latest event per dependency in the bus's key-value store and fire without correlating them; its execution fetches, parameterises, executes and checks a policy; and its delivery semantics depend on `atLeastOnce`, which also decides whether retries, rate-limit backlogs and acknowledgements behave the way the YAML suggests. Event data becomes cluster state through parameters, so where a parameter writes matters as much as what it reads.

## Can you explain this to a teammate?

A teammate added `retryStrategy: {steps: 5}` to an HTTP trigger and says failures are now handled. In two minutes, explain the two reasons it still drops failures (no `atLeastOnce`, so no retries; no status policy, so HTTP errors count as success), what to add, and why the dead-letter trigger is the place to record what is finally lost.

## Red-team this design

> A platform team offers a "generic deployer" Sensor. Any team can post `{"namespace": "...", "image": "...", "replicas": N}` to a webhook. The Sensor's `k8s` trigger has `operation: patch` on a Deployment named `app`, with parameters writing `body.namespace` to `metadata.namespace`, `body.image` to `spec.template.spec.containers.0.image`, and `body.replicas` with `useRawData: true` to `spec.replicas`. The service account has a ClusterRole that can patch Deployments in every namespace. `retryStrategy` is set to five steps "for reliability". The webhook has no authentication because "it is internal".

What can go wrong?

> [!success]- Discussion
> - **The event chooses the namespace and the image:** anyone who can reach the webhook can run any image in any namespace's `app` Deployment, with the cluster-wide patch permission. Fixed targets, fixed or allow-listed images, and namespaced RBAC are the minimum.
> - **`patch` creates when absent:** a namespace without an `app` Deployment gets one created from the parameterised source, so the deployer can create workloads as well as change them.
> - **`useRawData` on `replicas`:** a JSON object or a huge number goes straight into the spec. Validate in a filter (`type: number` with bounds, plus an expr that fails on strings) or do not take replicas from events.
> - **Retries without `atLeastOnce`:** the five steps never happen. With `atLeastOnce`, retried patches are idempotent, which is fine, but nothing records final failures without a `dlqTrigger`.
> - **No authentication:** "internal" networks are reachable from every compromised pod. Authenticate the webhook ([[03 - EventSources and Webhook Authentication]]) and filter on a verified identity.
> - **GitOps bypass:** this is push-based deployment from events. Argo CD will see drift and revert it (with self-heal) or leave it unrecorded. Have the event open a pull request or commit to Git instead ([[01 - Event-Driven Architecture with Argo Events]]).

## Common interview and system-design question

*"Design a trigger that starts a deployment only after two independent signals (a build and a security scan) have both arrived, reliably and exactly once per commit."* A strong answer separates condition state from execution: durable storage of the latest signal per kind, a reset or expiry so stale signals do not pair with fresh ones, and correlation by commit inside the action because a plain AND does not correlate. It makes execution at-least-once (acknowledge after the action), bounded (retries with backoff, a dead-letter path) and idempotent (deterministic run names, idempotent steps), and it verifies success with a real signal rather than "the API call returned". With Argo Events it names `conditions` with `&&`, the JetStream key-value state, `conditionsReset`, `atLeastOnce` (and why retries need it), `dlqTrigger`, status and label policies, and deterministic Workflow names, and it keeps the deployment itself flowing through Git and Argo CD.

## What to build next

Read [[06 - Argo Events Security and Service Accounts]] to give each trigger the narrowest service account and to see how parameters, sources and the Sensor pod template become attack surface. Then revisit [[06 - WorkflowTemplates and CronWorkflows]] and move any inline Workflow in your Sensors into a WorkflowTemplate referenced by name.

**Next:** [[06 - Argo Events Security and Service Accounts]]
