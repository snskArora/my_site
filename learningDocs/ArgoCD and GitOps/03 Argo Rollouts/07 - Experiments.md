#argocd #rollouts #progressive-delivery

# Experiments

> [!abstract] What you will learn
> - What the Experiment resource is: short-lived ReplicaSets, optional Services and AnalysisRuns, run side by side for a fixed time or until required analyses finish.
> - The exact lifecycle the controller follows, from `Pending` to `Running` to a final phase, and the rules that decide the final phase.
> - How a canary `experiment` step builds an Experiment from the stable and canary pod templates, why the experiment pods get their own pod-template hash, and how to pass those hashes to an analysis.
> - How a weighted experiment step sends a slice of real traffic to experiment pods, which routers allow it, and how the stable weight shrinks to make room.
> - What ends an experiment early, what `terminate` really does, and how the Rollout reacts to `Successful`, `Failed`, `Error` and `Inconclusive`.
> - How to debug an experiment from its template statuses, conditions, events, log lines and the `experiment_info` metric.

## The problem

A canary compares a new version with the old one while both serve users ([[04 - Canary Deployments]]). That comparison is unfair in two ways. The stable pods have been running for days, with warm caches and long-lived connections, while the canary pods started a minute ago. And the stable pods carry most of the traffic while the canary carries a sliver, so their latency and error figures come from very different loads. A metric that says "the canary is 20% slower than stable" may only be saying "new pods are slower than old ones".

The fix that automated canary analysis tools such as Kayenta (Netflix and Google's open-source canary judge) use is a **baseline**: start a fresh copy of the *old* version at the same moment and the same size as a fresh copy of the *new* version, give both the same traffic, and compare those two. Any difference is now the code, not the age or the load. A statistical test such as Mann-Whitney U (a test of whether two sets of measurements come from the same distribution) can then judge the difference.

Argo Rollouts provides this with the `Experiment` resource. An Experiment runs one or more pod templates as ReplicaSets for a limited time, optionally puts a Service in front of each, runs AnalysisRuns against them, and then cleans up. A canary Rollout can create one as a step. Experiments are also usable on their own for A/B/C tests (several variants running at once, each judged on its own metrics) or for testing a version that must not receive production traffic.

## The Experiment resource

An Experiment (`argoproj.io/v1alpha1`, short name `exp`) has a short spec (`ExperimentSpec` in `pkg/apis/rollouts/v1alpha1/experiment_types.go`):

| Field | Default | Meaning |
|---|---|---|
| `templates[]` | required | One entry per variant: `name`, `replicas` (default 1), `minReadySeconds`, `selector` (required), `template` (a pod template), optional `service` |
| `duration` | none | How long to run after **all** templates became available, as a Go duration string (`30s`, `5m`, `1h`). Without it the experiment runs until terminated, until an analysis fails, or until all `requiredForCompletion` analyses succeed |
| `progressDeadlineSeconds` | 600 | How long a template may go without progress towards full availability before it fails |
| `analyses[]` | none | AnalysisTemplate references: `name`, `templateName`, `clusterScope`, `args`, `requiredForCompletion` |
| `terminate` | `false` | Set to `true` to stop the experiment early |
| `scaleDownDelaySeconds` | 30 | Delay between the end of the experiment and scaling its ReplicaSets to zero |
| `dryRun`, `measurementRetention`, `analysisRunMetadata` | none | Passed through to every AnalysisRun the experiment creates ([[06 - Analysis and Metric Providers]]) |

The defaults are in `utils/defaults/defaults.go`: `GetExperimentProgressDeadlineSecondsOrDefault` falls back to `DefaultProgressDeadlineSeconds` (600) and `GetExperimentScaleDownDelaySecondsOrDefault` to `DefaultScaleDownDelaySeconds` (30).

> [!warning] An unparseable `duration` means "forever"
> `duration` is parsed with Go's `time.ParseDuration`, and the CRD schema accepts any string. `PassedDurations` in `utils/experiment/experiment.go` returns "not passed" when parsing fails, so `duration: 1d` (Go has no day unit) is accepted by the API server and the experiment never ends on time. Write `24h`.

### Validation

As with Rollouts, the Experiment spec is validated by the controller, not by an admission webhook. `VerifyExperimentSpec` in `utils/conditions/experiments.go` sets an `InvalidSpec` condition, and the controller stops reconciling that Experiment, when a template:

- has no `selector` ("… .Spec.Templates[%d].Selector" is reported as a missing field),
- has an empty selector, which would select every pod ("This experiment is selecting all pods at index %d. A non-empty selector is required."),
- has `minReadySeconds` larger than the progress deadline ("MinReadySeconds cannot be longer than ProgressDeadlineSeconds. Check template index %d"),
- has an empty name, or a name used twice ("Experiment %s has repeated template name '%s' in templates").

## The lifecycle

The experiment's `status.phase` reuses the AnalysisRun phase type: `Pending`, `Running`, `Successful`, `Failed`, `Error`, `Inconclusive`. Each template also has its own status in `status.templateStatuses[]`: `Progressing`, `Running`, `Successful`, `Failed` or `Error`.

```mermaid
flowchart TD
    C["Experiment created, phase Pending"] --> RS["Create one ReplicaSet per template, scale to replicas"]
    RS --> AV{"All templates fully available?"}
    AV -->|"no, deadline not passed"| RS
    AV -.->|"no progress for progressDeadlineSeconds"| F["Template Failed, experiment Failed"]
    AV -->|"yes"| R["Set status.availableAt, phase Running, start AnalysisRuns"]
    R --> D{"What happens first?"}
    D -->|"duration passed"| S["Templates Successful, phase from analyses or Successful"]
    D -->|"all required analyses Successful"| S2["Phase Successful, 'Required AnalysisRuns completed'"]
    D -->|"an analysis Failed, Error or Inconclusive"| X["Phase = that analysis phase"]
    D -->|"spec.terminate set"| T["Templates Successful, phase Successful unless something failed"]
    S --> CL["Terminate open AnalysisRuns, scale ReplicaSets to 0 after scaleDownDelaySeconds, delete Services"]
    S2 --> CL
    X --> CL
    T --> CL
    F --> CL
```

Step by step, as the controller implements it (`experiments/experiment.go`):

1. **Create.** For every template, `createReplicaSetForTemplate` creates a ReplicaSet named `<experiment>-<template>` with zero replicas, then the next pass scales it to `replicas`. The pod template gets a fresh `rollouts-pod-template-hash` label computed from the template, and the selector is extended with it.
2. **Wait for availability.** A template is `Running` once its available replicas equal its desired replicas, and `Progressing` before that. If a template makes no progress (no change in its replica counts) for `progressDeadlineSeconds`, it becomes `Failed` with "Template '%s' exceeded its progressDeadlineSeconds (%d)", which fails the experiment.
3. **Running.** When every template is `Running`, `calculateStatus` sets `status.availableAt` to now and the phase to `Running`. Only now are AnalysisRuns created, one per `analyses[]` entry, named `<experiment>-<analysis name>`. Before that, the controller only checks that the referenced AnalysisTemplate or ClusterAnalysisTemplate exists, and marks the analysis `Error` if it does not.
4. **Finish.** The first of these ends the experiment:
   - `duration` has passed since `availableAt`: every template becomes `Successful`. The experiment phase is then the analyses' combined phase if they have all completed or if any analysis is `requiredForCompletion`; otherwise it is simply `Successful`.
   - Every `requiredForCompletion` analysis is `Successful`: the phase becomes `Successful` with the message "Required AnalysisRuns completed".
   - Any analysis ends `Failed`, `Error` or `Inconclusive` while the templates are still running: the experiment takes that phase immediately.
   - A template fails or errors: the experiment takes that phase.
   - `spec.terminate: true` is set: templates that have not failed are marked `Successful`.
5. **Clean up.** Once the experiment is finished or terminating (`IsTerminating` in `utils/experiment/experiment.go`), the desired replica count of every template is 0. The controller annotates each ReplicaSet with `scale-down-deadline` (now plus `scaleDownDelaySeconds`), scales it to zero once the deadline passes, deletes the template Services once no pods are available, and terminates AnalysisRuns that are still running.

The combined analysis phase is the *worst* phase across runs, in the order `Successful`, `Running`, `Pending`, `Inconclusive`, `Error`, `Failed` (`analysisStatusOrder` in `utils/analysis/helpers.go`). Template statuses are combined the same way, worst first.

> [!warning] `terminate` ends an experiment as `Successful`
> Setting `spec.terminate: true` (which `kubectl argo rollouts terminate experiment NAME` does with the patch `{"spec":{"terminate":true}}`) marks running templates `Successful`. With no failed analysis, the experiment phase becomes `Successful`; the unit test `TestScaleDownRSWhenSvcNotDeleted` in `experiments/experiment_test.go` asserts exactly that. Terminate is "stop and pass", not "stop and fail". When the experiment belongs to a Rollout step, terminating it lets the Rollout continue.

### Without `duration`

With no `duration` and no `requiredForCompletion` analysis, nothing ends the experiment except a failure or `terminate`. The docs call this out: the experiment will "run indefinitely, until explicitly terminated". Analyses with no `count` keep measuring for as long as the experiment runs ([[06 - Analysis and Metric Providers]]). That is the right shape for a long A/B test and the wrong shape for a Rollout step, which would block forever.

### Template Services

A template with `service: {}` (or `service: {name: …}`) gets a Service once its ReplicaSet exists (`createTemplateService`):

- Name: the ReplicaSet name (`<experiment>-<template>`), or `service.name` if given.
- Selector: all labels of the ReplicaSet, which include the experiment's own pod-template hash, so the Service reaches only that template's pods.
- Ports: one per `containerPort` in the pod template, with the same protocol and name. A template with no container ports gets no Service at all.
- The Service is owned by the Experiment and annotated with `experiment.argoproj.io/name` and `experiment.argoproj.io/template-name`. If a Service with that name already exists and is not owned by this experiment and template, the template goes to `Error` with "service %s already exists and is not owned by experiment template %s".

`status.templateStatuses[].serviceName` and `.podTemplateHash` record what was created. The Service is deleted when the template scales down and has no available pods.

### Arguments the experiment can fill in

An experiment's analysis arguments can use four variables, resolved by `ResolveExperimentArgsValue` in `utils/template/template.go` when the AnalysisRun is created:

| Variable | Value |
|---|---|
| `{{templates.<name>.podTemplateHash}}` | The `rollouts-pod-template-hash` label of that template's ReplicaSet |
| `{{templates.<name>.replicaset.name}}` | The ReplicaSet name, which is also the default Service name |
| `{{experiment.availableAt}}` | `status.availableAt` in RFC 3339 format |
| `{{experiment.finishedAt}}` | `availableAt + duration` (only if `duration` is set): the planned end, not the actual one |

Any other `{{…}}` in an argument value makes AnalysisRun creation fail with "failed to resolve {{…}}", and the analysis is marked `Error`, which fails the experiment. Arguments are resolved by value only: `ResolveAnalysisRunArgs` copies `name` and `value` and drops `valueFrom`, so a secret reference must live in the AnalysisTemplate's own `args`, not in the Experiment's.

## Experiments as a canary step

A canary Rollout runs an Experiment with an `experiment` step. The step is blocking: the Rollout advances only when the Experiment is `Successful` (`completedCurrentCanaryStep` in `rollout/canary.go`).

```mermaid
sequenceDiagram
    participant R as "Rollout controller"
    participant E as "Experiment controller"
    participant A as "Analysis controller"
    R->>R: "Step is experiment, no current Experiment"
    R->>E: "Create Experiment rollout-hash-revision-step"
    E->>E: "Create baseline and canary ReplicaSets"
    E->>E: "All available: availableAt, phase Running"
    R->>R: "Weighted step: add experiment Services to router weights"
    E->>A: "Create AnalysisRun per analysis"
    A-->>E: "Run Successful or Failed"
    E-->>R: "Experiment phase Successful"
    R->>R: "Step completed, currentStepIndex + 1"
    E->>E: "Scale experiment ReplicaSets to 0 after delay"
```

### How the step becomes an Experiment

`GetExperimentFromTemplate` in `rollout/experiment.go` builds the Experiment:

- **Name:** `<rollout>-<pod hash of spec.template>-<revision>-<step index>`, for example `guestbook-6c54544bf9-4-0`. If that name exists and is not this Rollout's running, identical experiment, `createExperimentWithCollisionHandling` appends `-1`, `-2` and so on.
- **Owner:** the Rollout (a controller owner reference), with the Rollout's labels plus `rollouts-pod-template-hash` of the new version, and the revision annotation.
- **Spec:** `duration`, `dryRun`, `analysisRunMetadata` and `scaleDownDelaySeconds` come from the step. `progressDeadlineSeconds` comes from the **Rollout's** `spec.progressDeadlineSeconds` (600 if unset).
- **Templates:** each step template has a `specRef`: `stable` copies the pod template and `minReadySeconds` of the stable ReplicaSet, `canary` those of the new ReplicaSet. Any other value fails with "Invalid template step SpecRef: must be canary or stable". `replicas` defaults to 1. `selector` defaults to the source ReplicaSet's selector. `metadata.labels` are added to both the pod template and the selector, and `metadata.annotations` to the pod template.
- **Service:** a template gets a Service if it sets `weight` or `service`.
- **Analyses:** the step's `args` are resolved first by the Rollout (`BuildArgumentsForRolloutAnalysisRun`: plain values, `podTemplateHashValue`, `fieldRef`), then the Experiment resolves the `{{templates…}}` and `{{experiment…}}` variables in what is left.

The Experiment is created only when a stable ReplicaSet exists ("Cannot create experiment until stableRS exists"), which is always true during an update.

> [!danger] Experiment pods have their own hash, so query them by that hash
> `newReplicaSetFromTemplate` strips the copied `rollouts-pod-template-hash` label and computes a new one, on purpose: the docs say this lets "the metrics of the Experiment's pods to be delineated and queried separately from the metrics of the Rollout pods". Pass `{{templates.baseline.podTemplateHash}}` and `{{templates.canary.podTemplateHash}}` to the analysis. `valueFrom.podTemplateHashValue: Stable` or `Latest` resolve to the **Rollout's** stable and canary ReplicaSets, not to the experiment pods. The Kayenta page `docs/analysis/kayenta.md` at v1.10.2 uses `podTemplateHashValue` in its experiment example, so that example compares the Rollout's pods, not the experiment's.

> [!warning] A plain Service also selects experiment pods
> Experiment pods keep every label of the pod template they copied, for example `app: guestbook`. A basic canary's main Service selecting `app: guestbook` therefore sends a share of production traffic to the experiment pods too. With traffic routing this does not happen, because the controller pins the stable and canary Services to their ReplicaSets' hashes. For a basic canary, give the experiment its own labels through a `selector` override and `metadata.labels`, or accept the extra share.

### How the Rollout reacts

`reconcileExperiments` in `rollout/experiment.go` runs on every pass of a canary Rollout:

| Experiment phase | Rollout reaction |
|---|---|
| `Pending`, `Running` | Recorded as `status.canary.currentExperiment`; the step waits |
| `Successful` | The step is complete; `currentStepIndex` advances in the same pass |
| `Failed`, `Error` | Abort with "Experiment analysis phase is error/failed" plus the experiment's message: the Rollout goes back to stable, phase `Degraded` ([[04 - Canary Deployments]]) |
| `Inconclusive` | Pause condition `InconclusiveExperiment`, Rollout phase `Paused` |

Other experiments are terminated when they no longer belong to the current step: when the Rollout is aborted or fully promoted, when `promote` moves past the step, or when the template or steps change and the step machine restarts. Finished experiments are garbage-collected with `FilterExperimentsToDelete` (`utils/experiment/filter.go`): an experiment is deleted when the ReplicaSet with its pod hash is gone, and otherwise only the newest 5 successful and 5 unsuccessful are kept. The limits are the Rollout's `spec.analysis.successfulRunHistoryLimit` and `unsuccessfulRunHistoryLimit`, shared with AnalysisRuns.

> [!question] Verify: promoting after an inconclusive experiment
> The plugin's plain `promote` advances the step index for an inconclusive *step analysis* (`isInconclusive` in `pkg/kubectl-argo-rollouts/cmd/promote/promote.go` reads only `status.canary.currentStepAnalysisRunStatus`), but for an inconclusive experiment it only clears the pause conditions. No unit test at v1.10.2 covers what the controller does next. Until you have checked it on your own version, resolve an inconclusive experiment with an explicit `abort` or `promote --full`, and expect to see the Rollout's events and `status.pauseConditions` change.

An `InconclusiveExperiment` pause does not stop replica scaling; `haltProgress` in `rollout/context.go` only halts for `spec.paused` and `InconclusiveAnalysis`.

### Weighted experiment steps

With traffic routing, a step template can set `weight`, and the router sends that percentage of requests to the template's Service while the experiment is `Running` (`calculateWeightDestinationsFromExperiment` in `rollout/trafficrouting.go`). The docs example puts 5% on `experiment-baseline`, 5% on `experiment-canary` and leaves 90% on stable. For Istio, `processRoutes` in `rollout/trafficrouting/istio/istio.go` computes the stable weight as 100 minus the canary weight minus every experiment weight, clamped at zero. [[05 - Traffic Management and Plugins]] covers the reconcile that applies these "additional destinations".

Validation (`ValidateRolloutStrategyCanary` in `pkg/apis/rollouts/validation/validation.go`) rejects a template `weight`:

- without traffic routing: "Experiment template weight cannot be set unless TrafficRouting is enabled";
- with a router other than SMI (Service Mesh Interface, a vendor-neutral mesh API), ALB (the AWS Application Load Balancer), Istio or a traffic router plugin: "Experiment template weight is only available for TrafficRouting with SMI, ALB, Istio and Plugins at this time".

The docs page says SMI, ALB and Istio; the validation code also admits plugins. Whether a given plugin honours additional destinations is up to the plugin.

> [!tip] Put the experiment first
> At step 0 with no earlier `setWeight`, `GetCurrentSetWeight` returns 0, so a traffic-routed canary ReplicaSet has zero pods. An experiment as the first step therefore compares a fresh baseline with a fresh canary on equal small slices of traffic before the real canary receives anything. Experiment weights are applied even when the canary ReplicaSet has no available pods.

## Example

Ravi wants every `guestbook` release judged against a fresh baseline before the canary takes real weight. He uses Istio, a weighted experiment as the first step, and a Prometheus comparison of the two experiment templates. The Prometheus query assumes the scrape configuration copies the pod label `rollouts-pod-template-hash` into a `rollouts_pod_template_hash` metric label.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: error-rate-vs-baseline
  namespace: guestbook
spec:
  args:
    - name: baseline-hash
    - name: canary-hash
  metrics:
    - name: error-rate-ratio
      interval: 5m
      count: 6
      failureLimit: 1
      successCondition: result[0] <= 1.2
      provider:
        prometheus:
          address: http://prometheus.monitoring.svc:9090
          query: |
            (
              sum(rate(http_requests_total{namespace="guestbook",rollouts_pod_template_hash="{{args.canary-hash}}",code=~"5.."}[5m]))
              / sum(rate(http_requests_total{namespace="guestbook",rollouts_pod_template_hash="{{args.canary-hash}}"}[5m]))
            )
            /
            (
              sum(rate(http_requests_total{namespace="guestbook",rollouts_pod_template_hash="{{args.baseline-hash}}",code=~"5.."}[5m]))
              / sum(rate(http_requests_total{namespace="guestbook",rollouts_pod_template_hash="{{args.baseline-hash}}"}[5m]))
            )
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  progressDeadlineSeconds: 900
  selector:
    matchLabels:
      app: guestbook
  template:
    metadata:
      labels:
        app: guestbook
    spec:
      containers:
        - name: guestbook
          image: registry.example.com/guestbook:1.5.0
          ports:
            - name: http
              containerPort: 8080
              protocol: TCP
  strategy:
    canary:
      canaryService: guestbook-canary
      stableService: guestbook-stable
      trafficRouting:
        istio:
          virtualService:
            name: guestbook
            routes:
              - primary
      steps:
        - experiment:
            duration: 30m
            templates:
              - name: baseline
                specRef: stable
                replicas: 2
                weight: 5
              - name: canary
                specRef: canary
                replicas: 2
                weight: 5
            analyses:
              - name: error-rate
                templateName: error-rate-vs-baseline
                requiredForCompletion: true
                args:
                  - name: baseline-hash
                    value: "{{templates.baseline.podTemplateHash}}"
                  - name: canary-hash
                    value: "{{templates.canary.podTemplateHash}}"
        - setWeight: 20
        - pause:
            duration: 10m
        - setWeight: 50
        - pause:
            duration: 10m
```

What happens when Asha pushes `1.5.0` over `1.4.0` (revision 4):

1. Step 0 is an experiment. The canary ReplicaSet stays at 0 pods (no earlier `setWeight`). The Rollout creates Experiment `guestbook-<hash>-4-0` with templates `baseline` (the `1.4.0` pod template) and `canary` (`1.5.0`), two pods each, each with its own Service.
2. When all four pods are available, the experiment becomes `Running`, the Rollout adds both Services to the VirtualService at 5% each, and stable drops to 90%. The AnalysisRun `guestbook-<hash>-4-0-error-rate` starts with both experiment hashes filled in.
3. Every 5 minutes the analysis compares the canary's error rate with the baseline's. After 6 measurements it is `Successful`; because it is `requiredForCompletion`, the experiment ends `Successful` with "Required AnalysisRuns completed", even if the 30 minutes have not passed. If the canary's error rate is more than 1.2 times the baseline's twice, the run fails, the experiment fails, and the Rollout aborts before the canary ever took weight.
4. On success the Rollout moves to `setWeight: 20`. The experiment's weights leave the VirtualService (it is no longer the current, `Running` experiment), and 30 seconds later its ReplicaSets scale to zero.

A standalone Experiment, for example to test a release candidate against the current version without any Rollout, looks like this. Its pods carry `track` labels the production Service does not select, so they receive only test traffic sent to their own Services.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Experiment
metadata:
  name: guestbook-rc-smoke
  namespace: guestbook
spec:
  duration: 20m
  progressDeadlineSeconds: 300
  templates:
    - name: current
      replicas: 1
      service:
        name: guestbook-exp-current
      selector:
        matchLabels:
          app: guestbook-exp
          track: current
      template:
        metadata:
          labels:
            app: guestbook-exp
            track: current
        spec:
          containers:
            - name: guestbook
              image: registry.example.com/guestbook:1.4.0
              ports:
                - name: http
                  containerPort: 8080
                  protocol: TCP
    - name: candidate
      replicas: 1
      service:
        name: guestbook-exp-candidate
      selector:
        matchLabels:
          app: guestbook-exp
          track: candidate
      template:
        metadata:
          labels:
            app: guestbook-exp
            track: candidate
        spec:
          containers:
            - name: guestbook
              image: registry.example.com/guestbook:1.5.0-rc.1
              ports:
                - name: http
                  containerPort: 8080
                  protocol: TCP
```

> [!info] Built from
> `docs/features/experiment.md`, `docs/features/specification.md` and `docs/analysis/kayenta.md` in `argo-rollouts` at v1.10.2, with behaviour checked against `experiments/experiment.go`, `rollout/experiment.go` and `rollout/trafficrouting.go`. All three resources were validated against the v1.10.2 CRDs.

## Under the hood

The Experiment controller is one of the controllers inside the `argo-rollouts` binary ([[02 - Rollouts Architecture and the Rollout Resource]]), with 10 worker threads by default (`--experiment-threads`, `DefaultExperimentThreads` in `controller/controller.go`).

**Watching.** `NewController` in `experiments/controller.go` watches Experiments, ReplicaSets (enqueuing the owning Experiment only when replica counts change) and AnalysisRuns (enqueuing the owning Experiment only when a run completes, `enqueueIfCompleted`). Experiment changes also enqueue the owning Rollout, so a finished experiment wakes the Rollout up.

**`syncHandler`**, for each Experiment key:

1. Skips deleted experiments and those with a deletion timestamp.
2. `conditions.VerifyExperimentSpec`. An invalid spec sets the `InvalidSpec` condition, logs "Spec submitted is invalid" and stops.
3. `getReplicaSetsForExperiment` and `getServicesForExperiment` (`experiments/replicaset.go`, `experiments/service.go`) claim objects that have this Experiment as controller owner and carry its name and a defined template name in their annotations. Two ReplicaSets for one template is an error ("multiple ReplicaSets match single experiment template: %s").
4. `newExperimentContext` computes `isTerminating` once (`IsTerminating`: `spec.terminate`, a finished phase, a failed or errored template, a failed, errored or inconclusive analysis, or all required analyses successful).
5. `reconcile` (`experiments/experiment.go`):
   - `reconcileTemplate` for each template: create the ReplicaSet with zero replicas if missing; otherwise create or delete the template Service, add the `scale-down-deadline` annotation when the desired count is 0 (`addScaleDownDelay`), and scale the ReplicaSet to `CalculateTemplateReplicasCount` (0 once finished, terminating or the template completed; otherwise `replicas`). While the deadline has not passed, `scaleTemplateRS` keeps the original replica count. It then copies replica counts into the template status, applies the progress-deadline rule, and emits a `Template<Status>` event on every change ("Template '%s' transitioned from %s -> %s").
   - `reconcileAnalysisRun` for each analysis: before `availableAt`, only verify the template exists; then create the run once (`createAnalysisRun` with `CreateWithCollisionCounter`); then mirror the run's phase and message into `status.analysisRuns[]`; when terminating, set `spec.terminate` on unfinished runs. Phase changes emit `AnalysisRun<Phase>` events on the Experiment and, if a Rollout owns it, on the Rollout too, so Rollout notifications fire for experiment analyses.
   - `calculateStatus` combines `assessTemplates` and `assessAnalysisRuns` into the phase, as described in the lifecycle above, and `calculateExperimentConditions` sets the `Progressing` condition (reasons `ReplicaSetUpdated`, `NewReplicaSetAvailable`, and `ExperimentCompleted` with "Experiment %q has successfully ran and completed.").
   - `calculateEnqueueDuration` requeues the experiment at the earlier of `availableAt + duration` and the next template progress deadline, logging "Enqueueing Experiment in %s seconds".
6. `persistExperimentStatus` sends a JSON merge patch of the status to the Experiment itself. The Experiment CRD declares no status subresource (`subresources: {}` in `manifests/crds/experiment-crd.yaml`), so status is written like any other field. `recordEvent` emits `Experiment<Phase>` ("Experiment transitioned from %s -> %s"), as a Warning for `Error`, `Failed` and `Inconclusive`.

**ReplicaSet creation and collisions.** `newReplicaSetFromTemplate` names the ReplicaSet `<experiment>-<template>` without a hash, owns it by the Experiment, and annotates it with `experiment.argoproj.io/name` and `experiment.argoproj.io/template-name`. If creation fails with AlreadyExists and the existing ReplicaSet is not semantically equal (same owner, same pod template ignoring the hash, same annotations), the controller bumps the template's `collisionCount` in status and logs "Found a hash collision - bumped collisionCount (%d->%d) to resolve it".

**Rollout side.** `rolloutCanary` calls `reconcileExperiments` before `reconcileAnalysisRuns`. It cancels all experiments on abort or `promoteFull`; does nothing while an `InconclusiveAnalysis` pause exists; otherwise, on an experiment step, creates the experiment if needed (event `ExperimentCreated`, "Created Experiment '%s'") and reacts to its phase as in the table above. It then terminates experiments that are not current and deletes those `FilterExperimentsToDelete` selects. `reconcileTrafficRouting` adds `calculateWeightDestinationsFromExperiment` to the router call when the current experiment is `Running`. `completedCurrentCanaryStep` returns true for an experiment step only when the current experiment's phase is `Successful`. When old ReplicaSets are deleted by the revision history limit, experiments with the same pod hash are deleted with them (`reconcileRevisionHistoryLimit` in `rollout/sync.go`, "Cleaning up associated experiments with ReplicaSet '%s'").

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Experiment never ends, Rollout stuck on the experiment step | No `duration` and no `requiredForCompletion` analysis, or an unparseable `duration` such as `1d` | Set a valid `duration` (`24h`) or mark the deciding analysis `requiredForCompletion` |
| Experiment `Failed` with "Template '…' exceeded its progressDeadlineSeconds (…)" | Experiment pods not available in time (image pull, probes, quota, node capacity) | Fix the pods; for a step, raise the Rollout's `progressDeadlineSeconds`, which the experiment inherits |
| Experiment `InvalidSpec`: "MinReadySeconds cannot be longer than ProgressDeadlineSeconds" | The copied `minReadySeconds` exceeds the deadline | Lower `minReadySeconds` or raise the deadline |
| Analysis `Error`: "AnalysisTemplate verification failed …" or "failed to resolve {{…}}" | Template missing in the namespace (or `clusterScope` wrong), or a typo in a `{{templates.…}}` variable | Create the template; check variable names against the template names |
| Analysis compares the Rollout's pods, results look identical to the canary analysis | `podTemplateHashValue: Stable/Latest` used inside an experiment | Use `{{templates.<name>.podTemplateHash}}` |
| Basic canary: users see the experiment version more than expected | Experiment pods match the main Service's selector | Override `selector` and `metadata.labels` on the step templates, or use traffic routing |
| Rollout `InvalidSpec` mentioning experiment template weight | `weight` without traffic routing, or with NGINX, Traefik and other routers without support | Remove `weight` (use `service: {}` for a weightless Service) or use SMI, ALB, Istio or a plugin |
| Template `Error`: "service … already exists and is not owned by experiment template …" | A fixed `service.name` collides with an existing Service, for example from a previous experiment that has not been cleaned up | Use the default name or a unique one |
| Rollout `Paused` with `InconclusiveExperiment` | An experiment analysis ended `Inconclusive` | Decide explicitly: `abort`, or `promote --full`; see the verification note above |
| Someone ran `terminate experiment` to "stop a bad canary" and the Rollout moved on | Terminate ends the experiment `Successful` | Use `kubectl argo rollouts abort` on the Rollout to stop a bad release |
| Experiment pods linger 30 seconds after success | `scaleDownDelaySeconds` default | Expected; set `scaleDownDelaySeconds` on the step to change it |

## Debugging

- `kubectl argo rollouts get rollout guestbook` shows the experiment step and the Experiment in the resource tree; `kubectl argo rollouts get experiment NAME` (aliases `exp`, `experiments`) shows its templates, ReplicaSets, pods and AnalysisRuns. `kubectl argo rollouts list experiments` lists them. `kubectl argo rollouts terminate experiment NAME` ends one, as `Successful`.
- Status fields: `status.phase`, `status.message`, `status.availableAt`, `status.templateStatuses[]` (`status`, `message`, `replicas`, `availableReplicas`, `lastTransitionTime`, `serviceName`, `podTemplateHash`, `collisionCount`), `status.analysisRuns[]` (`name`, `analysisRun`, `phase`, `message`), `status.conditions[]` (`Progressing`, `InvalidSpec`). On the Rollout: `status.canary.currentExperiment` and `status.pauseConditions`.
- Events on the Experiment: `Template<Status>` ("Template '%s' transitioned from %s -> %s"), `AnalysisRun<Phase>`, `AnalysisRunTerminating`, `Experiment<Phase>`, `ScalingReplicaSet`, `ReplicaSetUpdateError`. On the Rollout: `ExperimentCreated`, the mirrored `AnalysisRun<Phase>` events, and `RolloutAborted` after a failed experiment.
- Controller log lines (field `experiment`): "Reconciling template", "Template progressed", "Marked AvailableAt: %v", "Enqueueing Experiment in %s seconds", "Created %s" (an AnalysisRun), "RS '%s' has not reached the scaleDownTime", "Claimed ReplicaSet '%s' for template '%s'", "Found a hash collision - bumped collisionCount (%d->%d) to resolve it". From the Rollout side: "Reconciling experiment step (stepIndex: %d)", "Canceling other running experiment '%s' owned by rollout", "Encountered collision of existing experiment %s …".
- Metrics (`controller/metrics/prommetrics.go`): `experiment_info{namespace,name,phase}` (1 per experiment), `experiment_reconcile` (histogram of reconcile time), `experiment_reconcile_error`. `experiment_phase` is deprecated in favour of `experiment_info`. [[09 - Operating Rollouts]] covers the full set.
- In Argo CD, `resource_customizations/argoproj.io/Experiment/health.lua` at v3.6.3 maps `Pending` and `Running` to `Progressing`, `Successful` to `Healthy`, and `Failed` and `Error` to `Degraded`. It has no branch for `Inconclusive`, so it returns an empty status, which never makes the application worse ([[09 - Health Assessment and Lua Health Checks]]).

## When to use experiments

| Situation | Use | Why |
|---|---|---|
| Judge a canary fairly against a version of the same age and load | `experiment` step with `specRef: stable` and `specRef: canary` | Removes warm-up and load bias from the comparison |
| Automated canary analysis with Kayenta or a statistical test | Experiment step plus Kayenta or a custom metric provider ([[06 - Analysis and Metric Providers]]) | Baseline and canary pods are labelled separately for scoped queries |
| Simple "error rate below 1%" gate on the canary | `analysis` step or background analysis, no experiment | An experiment adds pods and time without adding information |
| Long-running A/B/C test of several variants | Standalone Experiment without `duration`, terminated by hand | Each variant is a template with its own Service and analyses |
| Test a version that must not get production traffic | Standalone Experiment with labels no production Service selects | Pods exist only behind their own Services |
| Small slice of real traffic to the comparison pair | Weighted experiment step (SMI, ALB, Istio or a plugin) | Router sends exact percentages to each template |
| Comparing versions across clusters or regions | Not an Experiment | Experiments run in one namespace of one cluster |

## Sources

- `argo-rollouts` `docs/features/experiment.md` at v1.10.2
- `argo-rollouts` `docs/features/specification.md` at v1.10.2 (experiment step, `successfulRunHistoryLimit`, `unsuccessfulRunHistoryLimit`)
- `argo-rollouts` `docs/analysis/kayenta.md` at v1.10.2
- `argo-rollouts` `experiments/controller.go` at v1.10.2: `NewController`, `syncHandler`, `persistExperimentStatus`, `recordEvent`, `enqueueIfCompleted`
- `argo-rollouts` `experiments/experiment.go` at v1.10.2: `reconcile`, `reconcileTemplate`, `scaleTemplateRS`, `createTemplateService`, `createReplicaSetForTemplate`, `calculateEnqueueDuration`, `reconcileAnalysisRun`, `createAnalysisRun`, `ResolveAnalysisRunArgs`, `calculateStatus`, `assessTemplates`, `assessAnalysisRuns`, `newAnalysisRun`
- `argo-rollouts` `experiments/replicaset.go` at v1.10.2: `getReplicaSetsForExperiment`, `createReplicaSet`, `newReplicaSetFromTemplate`, `isReplicaSetSemanticallyEqual`, `addScaleDownDelay`, `scaleReplicaSetAndRecordEvent`
- `argo-rollouts` `experiments/service.go` and `experiments/conditions.go` at v1.10.2
- `argo-rollouts` `experiments/experiment_test.go` (`TestScaleDownRSWhenSvcNotDeleted`) and `experiments/analysisrun_test.go` (`TestCompleteExperimentOnSuccessfulRequiredAnalysisRun`, `TestCompleteExperimentWithNoRequiredAnalysis`) at v1.10.2
- `argo-rollouts` `utils/experiment/experiment.go` and `utils/experiment/filter.go` at v1.10.2: `IsTerminating`, `RequiredAnalysisRunsSuccessful`, `PassedDurations`, `CalculateTemplateReplicasCount`, `TemplateIsWorse`, `IsSemanticallyEqual`, `GetCurrentExperiment`, `FilterExperimentsToDelete`
- `argo-rollouts` `utils/conditions/experiments.go` at v1.10.2: `VerifyExperimentSpec`, message constants
- `argo-rollouts` `utils/template/template.go` at v1.10.2: `ResolveExperimentArgsValue`, `resolve`
- `argo-rollouts` `utils/analysis/helpers.go` (`analysisStatusOrder`, `IsWorse`) and `utils/analysis/factory.go` (`BuildArgumentsForRolloutAnalysisRun`) at v1.10.2
- `argo-rollouts` `utils/defaults/defaults.go` at v1.10.2: `GetExperimentProgressDeadlineSecondsOrDefault`, `GetExperimentScaleDownDelaySecondsOrDefault`, `DefaultAnalysisRunSuccessfulHistoryLimit`, `DefaultAnalysisRunUnsuccessfulHistoryLimit`
- `argo-rollouts` `rollout/experiment.go` at v1.10.2: `GetExperimentFromTemplate`, `reconcileExperiments`, `createExperimentWithCollisionHandling`, `cancelExperiments`, `deleteExperiments`
- `argo-rollouts` `rollout/canary.go` (`completedCurrentCanaryStep`), `rollout/trafficrouting.go` (`calculateWeightDestinationsFromExperiment`), `rollout/trafficrouting/istio/istio.go` (`processRoutes`), `rollout/context.go` (`haltProgress`, `SetCurrentExperiment`), `rollout/sync.go` at v1.10.2
- `argo-rollouts` `utils/replicaset/canary.go` at v1.10.2: `GetCurrentExperimentStep`, `GetCurrentSetWeight`
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/experiment_types.go` and `types.go` at v1.10.2: `ExperimentSpec`, `TemplateSpec`, `TemplateService`, `ExperimentAnalysisTemplateRef`, `RolloutExperimentStep`, `RolloutExperimentTemplate`, `PauseReasonInconclusiveExperiment`
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` at v1.10.2: `ValidateRolloutStrategyCanary`, `InvalidCanaryExperimentTemplateWeightWithoutTrafficRouting`
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/terminate/terminate.go`, `cmd/get/get_experiment.go`, `cmd/list/list_experiments.go`, `cmd/promote/promote.go` at v1.10.2
- `argo-rollouts` `controller/metrics/prommetrics.go`, `controller/metrics/experiments.go`, `controller/controller.go` at v1.10.2
- `argo-rollouts` `manifests/crds/experiment-crd.yaml` at v1.10.2
- `argo-cd` `resource_customizations/argoproj.io/Experiment/health.lua` at v3.6.3

## Key takeaways

- An Experiment runs one or more pod templates as short-lived ReplicaSets, optionally with Services and AnalysisRuns, and cleans them up when it ends.
- The clock starts at `status.availableAt`, when every template is fully available; analyses start only then.
- The phase is decided by the worst analysis or template status; `requiredForCompletion` analyses can end an experiment early as `Successful`; any failed, errored or inconclusive analysis ends it immediately.
- `terminate` ends an experiment as `Successful`, which lets a Rollout continue. Abort the Rollout to stop a bad release.
- A canary `experiment` step copies the stable and canary pod templates into new ReplicaSets with their own pod-template hashes; pass `{{templates.<name>.podTemplateHash}}` to analyses.
- The Rollout advances on `Successful`, aborts on `Failed` or `Error`, and pauses on `Inconclusive`.
- Weighted experiment steps need SMI, ALB, Istio or a plugin router, and take their weight out of the stable share.

## Common misconceptions

- **"An experiment is a separate canary with its own steps."** It has no steps. It runs templates at fixed sizes for a time, plus analyses.
- **"`specRef: stable` reuses the stable pods."** It copies the stable pod template into new pods with a new hash. That is the point: both sides start fresh.
- **"Experiment pods are invisible to my Services."** They keep the copied labels, so any Service selecting those labels reaches them.
- **"`duration` counts from creation."** It counts from the moment all templates became available.
- **"Terminating an experiment fails the Rollout step."** It passes it.
- **"`podTemplateHashValue: Latest` gives me the experiment canary's hash."** It gives the Rollout's canary ReplicaSet's hash.

## Self-check questions

1. A step experiment has `duration: 1h` and one analysis with `requiredForCompletion: true` that succeeds after 15 minutes. When does the experiment end, and with what message?
2. Why do experiment pods get a different pod-template hash from the Rollout's pods, even with the same pod spec?
3. A basic canary with a single Service selecting `app: guestbook` runs an experiment step. Who receives traffic during the experiment?
4. What does the Rollout do for each experiment phase?
5. Which routers allow `weight` on an experiment template, and how is the stable weight computed with Istio?
6. An experiment uses `duration: 2d`. What happens?

> [!success]- Answers
> 1. After about 15 minutes. `RequiredAnalysisRunsSuccessful` becomes true, `calculateStatus` sets the phase to `Successful` with "Required AnalysisRuns completed", and the experiment is now terminating, so its ReplicaSets scale down after `scaleDownDelaySeconds`. The duration no longer matters.
> 2. `newReplicaSetFromTemplate` removes the copied `rollouts-pod-template-hash` label and computes a new hash for the experiment's ReplicaSet. The docs say this is intentional so that experiment metrics can be queried separately from the Rollout's pods.
> 3. The Service selects every pod with `app: guestbook`: stable pods, any canary pods, and the experiment's baseline and canary pods, roughly in proportion to ready pods. To keep experiment pods out, override the step templates' `selector` and add distinguishing `metadata.labels`, or use traffic routing.
> 4. `Pending` or `Running`: waits, recording `status.canary.currentExperiment`. `Successful`: completes the step. `Failed` or `Error`: aborts with "Experiment analysis phase is error/failed". `Inconclusive`: adds the `InconclusiveExperiment` pause condition.
> 5. SMI, ALB, Istio and traffic router plugins (validation code; the docs page lists the first three). With Istio, stable = 100 − canary weight − the sum of experiment weights, clamped at 0.
> 6. Go's `time.ParseDuration` has no day unit, so parsing fails, `PassedDurations` reports "not passed" forever, and the experiment never ends on time. It ends only on failure, on a required analysis succeeding, or on `terminate`.

## Exercises

1. Read `calculateStatus` and `assessAnalysisRuns` in `experiments/experiment.go`. Build a truth table for templates `Running` or `Successful` against analyses `Running`, `Successful`, `Failed` and `Inconclusive`, with and without `requiredForCompletion`, and predict the experiment phase for each row.
2. Rewrite the example for a basic canary (no traffic routing). Which fields must go, and how do you keep production traffic away from the experiment pods? Write the step template `selector` and `metadata` you would use.
3. Design an RBAC policy for the `guestbook` namespace in which developers can read experiments but only the platform team can create, patch or terminate them. Explain why `patch` on `experiments` is as sensitive as `patch` on `rollouts/status`.
4. Write Prometheus alerts from `experiment_info` that fire when an experiment has been `Running` for more than twice its expected duration, and when any experiment ends `Inconclusive`.

## What changed in your mental model?

Before: an experiment sounds like a variant of a canary. After: it is a separate resource and controller that runs fixed-size copies of chosen pod templates, starts analyses only when every copy is ready, and decides one phase from the worst result. A Rollout uses it as a blocking step and maps its phase to continue, abort or pause. The interesting part is not the extra pods but the fresh baseline and the separate pod hashes, which make a fair, scoped comparison possible.

## Can you explain this to a teammate?

A teammate asks why the platform team added an experiment step when "we already have canary analysis". Explain in two minutes what bias a canary-versus-stable comparison has, how a baseline-versus-canary experiment removes it, and what it costs in pods and time.

## Red-team this design

> To compare versions fairly, the team adds an experiment step to every service's canary: `specRef: stable` and `specRef: canary`, one replica each, no `duration`, and an analysis that compares the two using `podTemplateHashValue: Stable` and `podTemplateHashValue: Latest`. Most services use a basic canary with one Service selecting `app: <name>`. On-call engineers are told to run `kubectl argo rollouts terminate experiment` if a canary looks bad. Developers have `patch` on all Argo Rollouts resources in their namespaces.

What can go wrong?

> [!success]- Discussion
> - **No end condition.** Without `duration` and without `requiredForCompletion`, the experiment ends only on failure or terminate. A healthy release blocks forever at step 0.
> - **Wrong hashes.** `podTemplateHashValue` resolves to the Rollout's stable and canary ReplicaSets, not to the experiment's pods. The analysis compares old stable pods with the (possibly empty) canary ReplicaSet and ignores the experiment completely.
> - **Experiment pods take production traffic.** With a basic canary and one Service selecting `app: <name>`, the experiment pods are behind the production Service from the moment they are ready.
> - **Terminate means pass.** The runbook tells on-call to "stop a bad canary" with an action that ends the experiment `Successful` and lets the Rollout continue to its next step. The right action is `abort` on the Rollout.
> - **One replica each.** One pod per side gives very noisy metrics; a statistical comparison needs enough traffic and enough pods to be meaningful.
> - **Broad write access.** Anyone who can patch Experiments can terminate them, which passes the gate. Treat write access to Experiments and AnalysisRuns like the power to promote.

## Common interview and system-design question

*"How would you make automated canary analysis trustworthy?"* A strong answer explains the biases of canary-versus-stable comparisons (pod age, cache warmth, unequal load) and proposes a baseline: fresh copies of old and new versions at equal size and equal traffic, compared with a statistical test or a ratio with a tolerance. It names how the pods are told apart in metrics (separate labels or pod hashes), what ends the comparison (fixed duration or required analyses), what happens on each outcome (continue, abort, human decision on inconclusive), and the cost (extra pods, slower releases). Strong candidates mention that the comparison needs enough traffic to be statistically meaningful, and that the power to stop or override the comparison must be restricted.

## What to build next

Read [[08 - Rollouts with Argo CD]] to see how Argo CD shows Rollouts and Experiments, and how its health checks and resource actions interact with steps like the one in the example.

**Next:** [[08 - Rollouts with Argo CD]]
