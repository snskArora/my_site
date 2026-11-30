#argocd #rollouts #progressive-delivery #observability

# Analysis and metric providers

> [!abstract] What you will learn
> - How AnalysisTemplates, ClusterAnalysisTemplates and AnalysisRuns fit together, and where a Rollout creates runs: background analysis, analysis steps, blue-green pre- and post-promotion, and experiments.
> - How a metric is scheduled (`interval`, `count`, `initialDelay`) and how each measurement is judged by `successCondition` and `failureCondition`, written in the expr expression language.
> - The exact counting rules that turn measurements into a metric result and metric results into a run result, including two places where the v1.10.2 docs and code disagree.
> - What `Successful`, `Failed`, `Error` and `Inconclusive` do to the Rollout, and how dry-run, measurement retention and TTL change the picture.
> - The eleven built-in metric providers and metric plugins (Alpha), where each one gets its credentials, and what that means for multi-tenant clusters.
> - How to debug an analysis that fails, errors or never finishes.

## The problem

The canary in [[04 - Canary Deployments]] has a `pause: {}` where Ravi looks at dashboards and decides. That gate is slow, inconsistent and absent at 3 a.m. What Ravi really checks is a handful of numbers: the canary's HTTP success rate, its latency, maybe a smoke test. If those checks can be written down, the controller can run them on a schedule and act on the result: continue, abort, or stop and ask a human.

Argo Rollouts calls this **analysis**. You describe the checks once in an AnalysisTemplate. The Rollout turns the template into an AnalysisRun at the right moment. The analysis controller (part of the same Argo Rollouts controller process) takes measurements from a metric provider, such as Prometheus or a Kubernetes Job, judges them, and the Rollout reacts to the run's final phase.

## The resources

| Resource | Scope | Who writes it | What it is |
|---|---|---|---|
| `AnalysisTemplate` | Namespace | You | Metrics, conditions, limits and named arguments. Never runs by itself |
| `ClusterAnalysisTemplate` | Cluster | Platform team | Same schema, usable from any namespace with `clusterScope: true` in the reference |
| `AnalysisRun` | Namespace | The Rollout controller (or you) | One execution: the merged metrics, resolved arguments and the results in `status` |
| `Experiment` | Namespace | The Rollout controller (or you) | Temporary ReplicaSets plus analyses; see [[07 - Experiments]] |

```mermaid
flowchart LR
    AT["AnalysisTemplate or ClusterAnalysisTemplate"] --> R["Rollout analysis reference with args"]
    R --> AR["AnalysisRun created in the Rollout namespace"]
    AR --> P["Metric provider: Prometheus, Job, Web, ..."]
    P --> M["Measurements judged by successCondition and failureCondition"]
    M --> PH["Run phase: Successful, Failed, Error, Inconclusive"]
    PH --> RO["Rollout: continue, abort or pause"]
```

An AnalysisTemplate may also list other templates in `spec.templates`, and the controller follows them recursively (`getAnalysisTemplatesFromRefs` in `rollout/analysis.go`). When several templates are combined, their metrics are merged into one AnalysisRun. Two metrics with the same name fail with "two metrics have the same name '…'", and the same argument with two different values fails with "Argument `…` specified multiple times with different values" (`flattenMetrics` and `flattenArgs` in `utils/analysis/helpers.go`).

## Where a Rollout runs analysis

| Where | Field | Created when | Effect of the result |
|---|---|---|---|
| Canary, background | `spec.strategy.canary.analysis` (optional `startingStep`) | When the steps reach `startingStep` (default 0) | Runs alongside the steps; `Failed`/`Error` aborts, `Inconclusive` pauses. Terminated when the Rollout is fully promoted |
| Canary, step | `steps[].analysis` | When that step becomes current | The step finishes only when the run is `Successful` |
| Blue-green, before switch | `spec.strategy.blueGreen.prePromotionAnalysis` | Before the active Service switches | See [[03 - Blue-Green Deployments]] |
| Blue-green, after switch | `spec.strategy.blueGreen.postPromotionAnalysis` | After the switch | See [[03 - Blue-Green Deployments]] |
| Experiment | `steps[].experiment.analyses` | With the experiment | See [[07 - Experiments]] |

Facts from `reconcileAnalysisRuns`, `reconcileStepBasedAnalysisRun` and `reconcileBackgroundAnalysisRun` in `rollout/analysis.go` that are easy to miss:

- **No analysis on the first deployment.** When `status.stableRS` is empty (initial deploy), the controller logs "Skipping analysis: … initialDeploy: true" and creates no run. Analysis only ever guards updates.
- **Runs are cancelled** when the Rollout is fully promoted, aborted, fully promoted by hand (`promoteFull`), or doing a fast rollback. Cancelling sets `spec.terminate: true` on the run.
- **Names** are `<rollout>-<pod-template-hash>-<revision>` for background runs and the same plus `-<step index>` for step runs (`newAnalysisRunFromRollout`). Runs carry the labels `rollout-type` (`Background`, `Step`, `PrePromotion`, `PostPromotion`), `step-index` for step runs, the `rollouts-pod-template-hash`, and the Rollout's selector labels, plus anything in `analysisRunMetadata`.
- **Ownership.** Each run has the Rollout as controller owner. Old runs are deleted beyond `spec.analysis.successfulRunHistoryLimit` and `unsuccessfulRunHistoryLimit`, both 5 by default (`utils/defaults/defaults.go`).
- **After an inconclusive pause.** Once a human resumes a Rollout that paused on an inconclusive background run, the controller creates a new background run (`needsNewAnalysisRun`). For an inconclusive step run, `promote` skips the step instead ([[04 - Canary Deployments]]).

## Arguments

Templates are parameterised with `spec.args`. A placeholder `{{args.<name>}}` (spaces inside the braces allowed) can appear in any string field of a metric, including queries, URLs, headers, and even `count` or `failureLimit`, which accept strings for that reason.

| Source | Where | Notes |
|---|---|---|
| Default `value` | Template `args[].value` | Used when the Rollout does not pass the argument |
| `valueFrom.secretKeyRef` | Template `args[]` only | Read at measurement time from a Secret **in the AnalysisRun's namespace**; redacted as `*****` in logs and measurement messages |
| `value` | Rollout `analysis.args[]` | Plain string |
| `valueFrom.podTemplateHashValue: Stable` or `Latest` | Rollout `analysis.args[]` | The stable or new ReplicaSet's `rollouts-pod-template-hash`, for queries that split by pod hash |
| `valueFrom.fieldRef.fieldPath` | Rollout `analysis.args[]` | A field of the Rollout, for example `metadata.labels['env']` (`BuildArgumentsForRolloutAnalysisRun` in `utils/analysis/factory.go`) |

Arguments from the Rollout are merged with the template's (`MergeArgs`). An argument with neither a value nor a default stops the run from being created with "args.… was not resolved".

> [!danger] A template author can read every Secret in the run's namespace
> `resolveArgs` in `analysis/analysis.go` fetches `secretKeyRef` Secrets with the controller's own client, which can read Secrets in every namespace. Any Secret in the AnalysisRun's namespace can therefore be placed into a query string, a Web metric URL or a header sent to any host. Whoever may create or edit AnalysisTemplates in a namespace (or ClusterAnalysisTemplates, which resolve secrets in every namespace that uses them) can read that namespace's Secrets. Grant those permissions as you would grant `get secrets`. [[08 - Rollouts with Argo CD]] and the multi-tenancy chapters return to this.

## How a metric is measured

Each entry in `metrics[]` (type `Metric` in `pkg/apis/rollouts/v1alpha1/analysis_types.go`) has one provider and these scheduling fields:

| Field | Default | Meaning |
|---|---|---|
| `interval` | none | Time between measurements (Go duration such as `30s`, `5m`) |
| `count` | none | Number of measurements. With neither `count` nor `interval` the effective count is 1; with only `interval` the metric runs until the run is terminated (`EffectiveCount`) |
| `initialDelay` | none | Wait this long after the run starts before the first measurement |
| `successCondition`, `failureCondition` | none | Expressions over `result` (next section) |
| `failureLimit` | 0 | Failed measurements tolerated; `-1` disables |
| `inconclusiveLimit` | 0 | Inconclusive measurements tolerated |
| `consecutiveErrorLimit` | 4 | Consecutive errored measurements tolerated |
| `consecutiveSuccessLimit` | 0 (disabled) | Consecutive successes required (since v1.8) |

`ValidateMetric` in `utils/analysis/factory.go` rejects, among others: `count > 1` without `interval` ("interval must be specified when count > 1"), more than one provider ("multiple providers specified"), `failureLimit: -1` with `consecutiveSuccessLimit: 0` ("failureLimit and consecutiveSuccessLimit cannot both be disabled"), and a `count` smaller than `failureLimit + consecutiveSuccessLimit`. A validation failure puts the whole run in `Error` with "Analysis spec invalid: …".

`generateMetricTasks` decides on each pass which metrics to measure: a metric is measured when it has never been measured (after `initialDelay`), or when `interval` has passed since the last measurement finished. After an **errored** measurement the next attempt comes after 10 seconds (`DefaultErrorRetryInterval`), whatever the interval. Measurements of different metrics run in parallel goroutines. Only the last 10 measurements per metric are kept in `status` (`DefaultMeasurementHistoryLimit`), unless `measurementRetention` raises it.

### Judging one measurement

The provider returns a value as `result`, and `EvaluateResult` in `utils/evaluate/evaluate.go` judges it. Expressions are compiled with **expr** (`github.com/expr-lang/expr`, a small expression language for Go), not govaluate as an older code comment says. Besides `result`, the environment has `asInt`, `asFloat`, `isNaN`, `isInf`, `isNil` and `default(result, value)`.

| `successCondition` | `failureCondition` | Measurement phase |
|---|---|---|
| empty | empty | **Successful** (unless the provider errored) |
| set | empty | Successful if true, otherwise **Failed** |
| empty | set | Failed if true, otherwise Successful |
| set | set | Failed if the failure condition is true; Successful if only the success condition is true; **Inconclusive** if neither is true |

An expression that cannot be evaluated (for example `result[0]` on an empty Prometheus vector, or a comparison with `nil`) makes the measurement `Error`, with a message that says "metric result is nil or empty: no data returned from the metric provider" when the result was empty. Write conditions that handle no data explicitly, as the docs show: `len(result) > 0 && result[0] >= 0.95` (fail on no data), `len(result) == 0 || result[0] >= 0.95` (pass on no data), or `default(result, 0) < 0.05` for Datadog's `nil`. A Prometheus division by zero produces `NaN`, which `isNaN(result[0])` can catch.

> [!warning] Docs and code disagree: no conditions means Successful
> The "Inconclusive Runs" section of `docs/features/analysis.md` at v1.10.2 says a run can become Inconclusive "when a metric defines no success or failure conditions". In the code, a metric with neither condition is `Successful` on every measurement that does not error, and the unit test `TestEvaluateResultNoFailureConditionAndNoSuccessCondition` asserts exactly that. To get a human decision, set both conditions with a gap between them.

### From measurements to a metric result

`assessMetricStatus` and `assessMetricFailureInconclusiveOrError` in `analysis/analysis.go` apply these rules, in this order, after each completed measurement:

1. **Failed** if failed measurements are **greater than** `failureLimit` (and `failureLimit` is not -1).
2. **Inconclusive** if inconclusive measurements are greater than `inconclusiveLimit`.
3. **Error** if consecutive errors are greater than `consecutiveErrorLimit` (default 4, so the fifth error in a row). Later rules in this list override earlier ones when several apply at once.
4. **Successful** if `consecutiveSuccessLimit` is set and reached.
5. When `count` is reached: Successful if only `failureLimit` applies; **Failed** if only `consecutiveSuccessLimit` applies and was not reached; **Inconclusive** if both apply and neither decided.
6. Otherwise the metric keeps running. If the run is being terminated, a running metric becomes **Successful**.

> [!warning] Docs and code disagree: `failureLimit: 3` tolerates three failures
> `docs/features/analysis.md` says of its `failureLimit: 3` examples that the analysis fails "after three failed measurements". The code fails when `failed > failureLimit`, so it fails on the **fourth**. The unit test `TestAssessMetricStatusFailureLimit` confirms it: three failures with `failureLimit: 3` is still `Running`. With the default `failureLimit: 0`, the first failed measurement fails the metric.

Errors are not failures. A Prometheus server that is down produces `Error` measurements, which reset neither the failure count nor anything else, and only `consecutiveErrorLimit` turns them into a result. A successful, failed or inconclusive measurement resets the consecutive error count.

### From metrics to a run result, and to the Rollout

`assessRunStatus` keeps the run `Running` until every metric has completed, then takes the **worst** metric phase in this order: Successful, Running, Pending, Inconclusive, Error, Failed (`analysisStatusOrder` in `utils/analysis/helpers.go`). As soon as any non-dry-run metric is Failed, Error or Inconclusive, the run is "terminating" (`IsTerminating`): no new measurements start, in-flight ones are terminated, and other metrics that are still running count as Successful. The run's `status.message` names the culprit, for example `Metric "success-rate" assessed Failed due to failed (1) > failureLimit (0)`.

| Run phase | Canary step analysis | Canary background analysis | Blue-green |
|---|---|---|---|
| `Successful` | Step completes | Nothing; the steps continue | Promotion continues |
| `Failed` or `Error` | Abort ("Step-based analysis phase error/failed") | Abort ("Background analysis phase error/failed") | Abort |
| `Inconclusive` | Pause, reason `InconclusiveAnalysisRun` | Pause, reason `InconclusiveAnalysisRun` | Pause |

A terminated run whose metrics never failed ends `Successful`, with the message "Run Terminated". That is how an indefinite background run ends when the Rollout completes, and also how a run ends when someone runs `kubectl argo rollouts terminate analysisrun`.

## Dry-run, retention and TTL

- **Dry-run** (`dryRun[].metricName`, since v1.2) runs metrics but ignores their results for the run phase and for termination. They are counted separately in `status.dryRunSummary`. Use it to trial a new metric on real rollouts before it can abort anything. The Rollout can set it per reference (`analysis.dryRun`) without editing the template.
- **Measurement retention** (`measurementRetention[]` with `metricName` and `limit`) keeps more than the default 10 measurements per metric.
- **TTL** (`spec.ttlStrategy` with `secondsAfterCompletion`, `secondsAfterSuccess`, `secondsAfterFailure`, since v1.7) deletes a completed AnalysisRun after a time. It is a field of the AnalysisRun only, so it applies to runs you create yourself; runs created by Rollouts are cleaned up by the history limits.

> [!warning] `metricName` is an unanchored regular expression
> `GetDryRunMetrics` and `GetMeasurementRetentionMetrics` match with Go's `regexp.MatchString`, which searches anywhere in the name. `metricName: error` also matches `error-rate` and `http-errors`. Use `^error$` for one metric. For all metrics use `.*`, as the docs do; the field's own description says "Wildcard '*' is supported", but `*` alone is not a valid regular expression, matches nothing, and puts the run in `Error` with "dryRun[0]: Rule didn't match any metric name(s)".

## Metric providers

Each metric sets exactly one provider. `NewProvider` in `metricproviders/metricproviders.go` builds it on every measurement. Since v1.10.2's docs state that "No new metric integrations are accepted in the core controller", new providers arrive as plugins.

| Provider | Field | What it measures | `result` | Credentials |
|---|---|---|---|---|
| Prometheus | `prometheus` | A PromQL query (Prometheus's query language), instant or `rangeQuery` | Vector or matrix: array of floats; scalar: a float | `address` (or env `ARGO_ROLLOUTS_PROMETHEUS_ADDRESS`), `headers`, `authentication.sigv4` (AWS request signing, for Amazon Managed Prometheus) or `authentication.oauth2`; `timeout` default 30 s |
| Datadog | `datadog` | A v1 `query` or v2 `queries` plus `formula` | A number, or `nil` for no data | Secret `datadog` in the controller namespace, or env vars, or `secretRef` (`namespaced: true` reads it from the run's namespace) |
| New Relic | `newRelic` | An NRQL query (New Relic Query Language) | The query result | Secret `newrelic` (or `profile`) in the controller namespace |
| Wavefront | `wavefront` | A Wavefront query | The query result | Secret `wavefront-api-tokens` in the controller namespace |
| InfluxDB | `influxdb` | A Flux query (InfluxDB's query language) | The query result | Secret `influxdb` (or `profile`) in the controller namespace |
| CloudWatch | `cloudWatch` | `metricDataQueries` over an `interval` | `MetricDataResults` | The controller's AWS credentials (AWS SDK default configuration chain) |
| Graphite | `graphite` | A Graphite query | The data points | `address` |
| Apache SkyWalking | `skywalking` | A GraphQL query to SkyWalking | The query result | `address` |
| Kayenta | `kayenta` | Statistical comparison of canary against baseline, through a Kayenta server | Score: `>= threshold.pass` Successful, `>= marginal` Inconclusive, else Failed | `address` and Kayenta accounts |
| Web | `web` | Any HTTP endpoint; `jsonPath` (default `{$}`) picks the value | The JSON value | `headers` (often from `secretKeyRef` args), `authentication.oauth2`; `timeoutSeconds` default 10 |
| Job | `job` | A Kubernetes Job built from `spec` | Successful if the Job succeeds, Failed if it fails, Inconclusive if a pod is stuck in `ErrImagePull`, `ImagePullBackOff` or `InvalidImageName` | The Job's own service account |
| Plugin | `plugin` | Whatever the plugin implements | Plugin-defined | Plugin-defined |

Job provider details (`metricproviders/job/job.go`): the Job is created in the AnalysisRun's namespace, owned by the run, labelled `analysisrun.argoproj.io/uid`, unless the controller sets `ARGO_ROLLOUTS_ANALYSIS_JOB_NAMESPACE` (another namespace) or `ARGO_ROLLOUTS_ANALYSIS_JOB_KUBECONFIG` (another cluster), in which case there is no owner reference. A terminated run deletes its in-flight Jobs. Kayenta's model of comparing a baseline with a canary pairs naturally with [[07 - Experiments]].

> [!warning] Metric plugins are Alpha
> `docs/analysis/plugins.md` at v1.10.2 marks metric provider plugins "Alpha Feature (Since 1.5.0)". They are configured under `metricProviderPlugins` in `argo-rollouts-config` and installed exactly like traffic router plugins ([[05 - Traffic Management and Plugins]]), with the same startup and supply-chain risks. A metric references one as `provider.plugin.<name>: {…}`. The listed plugins include Honeycomb, OpenSearch, OpsMx and an AI-based plugin.

> [!danger] Providers act with the controller's reach and credentials
> - The **Job** provider makes the controller create Jobs, with any pod spec and service account, in the run's namespace. A user who may create AnalysisTemplates and Rollouts, but not Pods, can still run Pods through the controller. Pod Security admission still applies to those Pods.
> - The **Web** and **Prometheus** providers make HTTP requests from the controller pod to any address the template names, including cluster-internal services and cloud metadata endpoints. This is server-side request forgery (SSRF, making a server send requests on an attacker's behalf) by design; restrict the controller's egress with a NetworkPolicy.
> - Datadog, New Relic, Wavefront and InfluxDB credentials live in the controller namespace and are shared by **every** AnalysisTemplate in the cluster. A tenant cannot read them, but can run queries with them against the whole account.

## Example

The `http-success-rate` template used by [[04 - Canary Deployments]], plus a cluster-wide smoke test and a Rollout that uses both with background analysis, a step analysis and a dry-run latency metric.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: http-success-rate
  namespace: guestbook
spec:
  args:
    - name: service-name
    - name: canary-hash
      value: ""
    - name: prometheus-address
      value: http://prometheus.monitoring.svc:9090
  metrics:
    - name: success-rate
      interval: 1m
      count: 5
      failureLimit: 1
      successCondition: len(result) > 0 && (isNaN(result[0]) || result[0] >= 0.99)
      failureCondition: len(result) > 0 && !isNaN(result[0]) && result[0] < 0.95
      inconclusiveLimit: 1
      provider:
        prometheus:
          address: "{{args.prometheus-address}}"
          timeout: 20
          query: |
            sum(rate(http_requests_total{service="{{args.service-name}}",code!~"5.."}[2m]))
            /
            sum(rate(http_requests_total{service="{{args.service-name}}"}[2m]))
    - name: p99-latency
      interval: 1m
      count: 5
      successCondition: len(result) > 0 && result[0] < 0.5
      provider:
        prometheus:
          address: "{{args.prometheus-address}}"
          query: |
            histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{service="{{args.service-name}}"}[2m])))
---
apiVersion: argoproj.io/v1alpha1
kind: ClusterAnalysisTemplate
metadata:
  name: smoke-test
spec:
  args:
    - name: url
  metrics:
    - name: smoke
      provider:
        job:
          spec:
            backoffLimit: 0
            activeDeadlineSeconds: 300
            template:
              spec:
                restartPolicy: Never
                containers:
                  - name: smoke
                    image: registry.example.com/tools/smoke:2.1.0
                    args: ["--url", "{{args.url}}"]
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  analysis:
    successfulRunHistoryLimit: 3
    unsuccessfulRunHistoryLimit: 5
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
            - containerPort: 8080
  strategy:
    canary:
      canaryService: guestbook-canary
      stableService: guestbook-stable
      analysis:
        startingStep: 1
        templates:
          - templateName: http-success-rate
        args:
          - name: service-name
            value: guestbook-canary
          - name: canary-hash
            valueFrom:
              podTemplateHashValue: Latest
        dryRun:
          - metricName: ^p99-latency$
      steps:
        - setWeight: 10
        - analysis:
            templates:
              - templateName: smoke-test
                clusterScope: true
            args:
              - name: url
                value: http://guestbook-canary.guestbook.svc/healthz
        - setWeight: 30
        - pause:
            duration: 5m
        - setWeight: 60
        - pause:
            duration: 5m
```

What happens on the next update:

1. Step 0 (`setWeight: 10`) runs with no analysis; the background analysis starts at step index 1.
2. Step 1 creates the step run `guestbook-<hash>-<revision>-1` from `smoke-test`. One measurement (no `count`, no `interval`): the Job's exit status decides. A failed Job aborts the Rollout. At the same time the background run `guestbook-<hash>-<revision>` starts.
3. The background run measures both metrics every minute, five times. `success-rate` fails on the **second** measurement below 95% (`failureLimit: 1`), which aborts. A value between 95% and 99% is inconclusive; the second such value (`inconclusiveLimit: 1`) pauses the Rollout for a human. `p99-latency` is dry-run: its results show in `status.dryRunSummary` but cannot abort.
4. If both metrics complete five measurements cleanly before the steps end, the background run is `Successful` and the remaining steps run without further analysis. If the steps end first, the run is terminated and ends `Successful`.

> [!info] Built from
> `docs/features/analysis.md`, `docs/analysis/prometheus.md` and `docs/analysis/job.md` in `argo-rollouts` at v1.10.2, with the counting rules checked against `assessMetricStatus` and `EvaluateResult`. All three resources were validated against the v1.10.2 CRDs.

## Under the hood

**Rollout side** (`rollout/analysis.go`), called from `rolloutCanary` as `reconcileAnalysisRuns`:

1. If the Rollout is fully promoted, aborted, `promoteFull`, fast-rolling-back or on its first deploy, log "Skipping analysis: …" and cancel current runs (`cancelAnalysisRuns` patches `spec.terminate: true`).
2. Otherwise `reconcileStepBasedAnalysisRun`: if the current step has no analysis, or the current run belongs to an earlier step, cancel it; if no run exists, build one with `createAnalysisRun` (arguments from `BuildArgumentsForRolloutAnalysisRun`, templates from `getAnalysisTemplatesFromRefs`, merged by `NewAnalysisRunFromTemplates`) and log "Created AnalysisRun for step '%d'"; then map the run's phase to a pause or an abort.
3. `reconcileBackgroundAnalysisRun`: skip before `startingStep`; create "Created background AnalysisRun"; map the phase the same way.
4. Cancel runs that are no longer current, delete runs beyond the history limits, and record `status.canary.currentStepAnalysisRunStatus` and `currentBackgroundAnalysisRunStatus`.

**Analysis side** (`analysis/analysis.go`), in the analysis controller's `reconcileAnalysisRun` for each AnalysisRun:

1. Completed runs: delete if the TTL has passed (`maybeGarbageCollectAnalysisRun`), otherwise stop.
2. Resolve arguments with secrets replaced by a placeholder (`getResolvedMetricsWithoutSecrets`), validate the metrics (`ValidateMetrics`), dry-run and retention rules. Any failure sets `Error`.
3. `generateMetricTasks` picks the metrics due now and logs "Taking %d Measurement(s)...".
4. `runMeasurements` resolves real secret values (`resolveArgs`), then for each task calls the provider's `Run`, `Resume` (for asynchronous providers such as Job and Kayenta) or `Terminate`, in parallel, and updates counters.
5. `assessRunStatus` computes metric and run phases, emits `Metric<Phase>` events ("Metric '%s' Completed. Result: %s") and, on completion, `AnalysisRun<Phase>` ("Analysis Completed. Result: %s").
6. `garbageCollectMeasurements` trims history; `calculateNextReconcileTime` requeues the run for its next due measurement ("Enqueueing analysis after %v").

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Analysis never runs on a brand-new Rollout | Analysis is skipped on the initial deploy | Expected; it guards updates only |
| Run `Error`: "Analysis spec invalid: …" | `ValidateMetric` rule (count without interval, two providers, limits) or a dry-run rule that matches nothing | Read the message; fix the template |
| Rollout cannot create the run: "args.… was not resolved" | Template argument with no default and not passed by the Rollout | Pass it, or give a default |
| Metric `Error` after five quick failures | Provider unreachable, auth failure, or a condition that cannot be evaluated (empty result) | Fix connectivity; handle empty and `nil` results in the condition |
| Analysis passes although the canary is broken | No conditions (always Successful); a query that matches the stable too; `len(result) == 0 ||` passing on no data | Set both conditions; query by canary Service or pod hash; decide what "no data" means |
| Fails later than expected | `failureLimit: N` tolerates N failures | Use `failureLimit` = tolerated failures, not "fail at" |
| Rollout paused with `InconclusiveAnalysisRun` | Value between the two conditions, or `count` reached with `consecutiveSuccessLimit` unmet while `failureLimit` holds | Decide: `promote` or `abort`; adjust thresholds |
| Dry-run metric still aborts, or other metrics become dry-run | `metricName` regex unanchored or wrong | Anchor with `^…$` |
| Job metric Inconclusive immediately | Image pull failure in the Job's pod | Fix the image or pull secret |
| Many old AnalysisRuns | Runs created outside Rollouts have no history limit | `ttlStrategy` on those runs |

## Debugging

- `kubectl argo rollouts get rollout guestbook` shows each AnalysisRun in the tree with its phase and counts of successful, failed and errored measurements.
- `kubectl get analysisrun -n guestbook -l rollout-type=Background` (or `Step`), then `kubectl get analysisrun <name> -o yaml`: `status.phase`, `status.message`, `status.metricResults[]` (`count`, `successful`, `failed`, `inconclusive`, `error`, `consecutiveError`, `measurements[]` with `value`, `phase`, `message`), `status.runSummary` and `status.dryRunSummary`.
- Test a template without a rollout: `kubectl argo rollouts create analysisrun --from http-success-rate -a service-name=guestbook-canary --watch` (`--global` for a ClusterAnalysisTemplate, `--from-file` for a local file).
- Stop a run by hand: `kubectl argo rollouts terminate analysisrun <name>`.
- Events on the AnalysisRun: `MetricSuccessful`, `MetricFailed`, `MetricError`, `MetricInconclusive`, `AnalysisRunSuccessful`, `AnalysisRunFailed`, `AnalysisRunError`, `AnalysisRunInconclusive` (Warning type for Failed and Error).
- Controller log lines: "Taking %d Measurement(s)...", "Running initial measurement", "Running overdue measurement", "Waiting until start delay duration passes", "Measurement had error: %s", "Metric '%s' transitioned from %s -> %s", "Metric Assessment Result - Failed: failed (2) > failureLimit (1)".
- Metrics (`controller/metrics/prommetrics.go`): `analysis_run_info{phase=...}`, `analysis_run_metric_phase{metric,type,dry_run,phase}`, `analysis_run_metric_type`, `analysis_run_reconcile` and `analysis_run_reconcile_error`; `analysis_template_info` and `analysis_template_metric_info` for inventories.

## When to use analysis

| Situation | Use | Why |
|---|---|---|
| Continuous health check during the whole canary | Background analysis with `interval`, no `count` | Runs until the Rollout completes; aborts as soon as limits are crossed |
| A gate at a specific point | Step analysis with a `count` | The step waits for a verdict |
| Functional check (smoke test, synthetic transaction) | Job provider | Exit code is the verdict |
| Canary versus baseline comparison | Kayenta, or an Experiment with analysis ([[07 - Experiments]]) | Compares like with like rather than against a fixed threshold |
| You want metrics to inform but a human to decide | Both conditions with a gap (Inconclusive) | Pauses for judgement instead of aborting |
| A new metric you do not yet trust | `dryRun` | Collects results without risk |
| A provider that is not built in | Metric plugin (Alpha), or a Web metric against an adapter | Core accepts no new providers |
| Shared checks across many teams | ClusterAnalysisTemplate, owned by the platform team | One definition; remember it resolves secrets in each tenant namespace |

## Sources

- `argo-rollouts` `analysis/analysis.go` at v1.10.2: `reconcileAnalysisRun`, `getResolvedMetricsWithoutSecrets`, `generateMetricTasks`, `resolveArgs`, `runMeasurements`, `assessRunStatus`, `assessMetricStatus`, `assessMetricFailureInconclusiveOrError`, `calculateNextReconcileTime`, `garbageCollectMeasurements`, `maybeGarbageCollectAnalysisRun`, `isAnalysisRunTtlExceeded`, `DefaultMeasurementHistoryLimit`, `DefaultErrorRetryInterval`
- `argo-rollouts` `analysis/analysis_test.go` at v1.10.2: `TestAssessMetricStatusFailureLimit`
- `argo-rollouts` `utils/evaluate/evaluate.go` and `evaluate_test.go` at v1.10.2: `EvaluateResult`, `EvalCondition`, `formatEvalError`, `TestEvaluateResultNoFailureConditionAndNoSuccessCondition`
- `argo-rollouts` `utils/analysis/factory.go` at v1.10.2: `BuildArgumentsForRolloutAnalysisRun`, `ValidateMetrics`, `ValidateMetric`
- `argo-rollouts` `utils/analysis/helpers.go` at v1.10.2: `analysisStatusOrder`, `IsWorse`, `IsTerminating`, `GetDryRunMetrics`, `GetMeasurementRetentionMetrics`, `MergeArgs`, `NewAnalysisRunFromTemplates`, `flattenArgs`, `flattenMetrics`
- `argo-rollouts` `rollout/analysis.go` at v1.10.2: `reconcileAnalysisRuns`, `reconcileStepBasedAnalysisRun`, `reconcileBackgroundAnalysisRun`, `needsNewAnalysisRun`, `cancelAnalysisRuns`, `createAnalysisRun`, `newAnalysisRunFromRollout`, `getAnalysisTemplatesFromRefs`
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/analysis_types.go` at v1.10.2: `Metric`, `EffectiveCount`, `MetricProvider`, provider types, `DryRun`, `MeasurementRetention`, `TTLStrategy`, `AnalysisPhase`
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2: `RolloutAnalysis`, `AnalysisRunArgument`, `ValueFromPodTemplateHash`, rollout-type labels
- `argo-rollouts` `metricproviders/metricproviders.go` at v1.10.2: `NewProvider`, `Type`, `GetAnalysisJobClientset`, `GetAnalysisJobNamespace`
- `argo-rollouts` `metricproviders/{prometheus,datadog,newrelic,wavefront,influxdb,kayenta,webmetric,job}/` at v1.10.2: provider construction, credential lookup, timeouts, `evaluateResult` (Kayenta), `newMetricJob`
- `argo-rollouts` `utils/defaults/defaults.go` at v1.10.2: `DefaultAnalysisRunSuccessfulHistoryLimit`, `DefaultAnalysisRunUnsuccessfulHistoryLimit`, `DefaultConsecutiveErrorLimit`
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/create/create.go` and `terminate/terminate.go` at v1.10.2
- `argo-rollouts` `controller/metrics/prommetrics.go` at v1.10.2
- `argo-rollouts` `docs/features/analysis.md`, `docs/analysis/plugins.md`, `docs/analysis/job.md`, `docs/analysis/prometheus.md`, `docs/analysis/datadog.md`, `docs/analysis/kayenta.md` at v1.10.2

## Key takeaways

- A Rollout turns AnalysisTemplates into AnalysisRuns at defined points; the analysis controller measures, judges and reports a phase; the Rollout continues, aborts or pauses.
- No analysis runs on the first deployment, and runs are cancelled on promotion, abort and full promotion.
- A measurement with no conditions is Successful. Success only means failure-if-false; failure only means success-if-false; both leave a gap that is Inconclusive.
- A metric fails when failures exceed `failureLimit` (default 0), errors when consecutive errors exceed 4, and is Inconclusive when inconclusive measurements exceed `inconclusiveLimit` (default 0). The run takes the worst metric.
- Failed and Error abort the Rollout; Inconclusive pauses it; a terminated run without failures is Successful.
- Empty results and `nil` must be handled in the condition, or they become errors.
- Template authors can read Secrets in the run's namespace, Job metrics run Pods through the controller, and Web metrics make requests from the controller pod: treat template authorship as privileged.

## Common misconceptions

- **"`failureLimit: 3` fails on the third failure."** It fails on the fourth.
- **"A metric with no conditions is Inconclusive."** It is Successful at v1.10.2, whatever the docs say.
- **"A Prometheus outage fails the rollout quickly."** Outages are errors, retried every 10 seconds, and only the fifth consecutive error turns the metric into Error (which then aborts).
- **"Background analysis must pass before the rollout completes."** An indefinite background run is terminated at completion and ends Successful; only a failure before that matters.
- **"`dryRun: metricName: '*'` makes everything dry-run."** It is an invalid regular expression and errors the run; use `.*`.
- **"Analysis protects the first rollout of a new app."** It is skipped on the initial deploy.

## Self-check questions

1. A metric has `interval: 1m`, no `count`, `failureLimit: 2` and only a `successCondition`. When does it end, and with which phase, if the canary is bad from the start?
2. What phase does a measurement get when `successCondition` is `result[0] > 0.9`, there is no `failureCondition`, and Prometheus returns an empty vector?
3. Two metrics are in one run. One is dry-run and Failed, the other is Successful. What is the run's phase? What if the dry-run metric is replaced by a normal metric that is Inconclusive?
4. Why can a user with `create` on AnalysisTemplates in a namespace read that namespace's Secrets?
5. A Rollout paused with `InconclusiveAnalysisRun` from its background analysis. Ravi runs `promote`. What happens to the background analysis?
6. When does an analysis step's run get cancelled even though it has not finished?

> [!success]- Answers
> 1. It fails on the third failed measurement, about two minutes after the first one (measurements at 0, 1 and 2 minutes): `failed (3) > failureLimit (2)`. Without a `failureCondition`, each measurement where the success condition is false is Failed. The metric becomes Failed, the run is Failed (worst phase), and the Rollout aborts.
> 2. `Error`. `result[0]` cannot be evaluated on an empty array, and the message says the metric result is nil or empty. After more than 4 consecutive errors (the default `consecutiveErrorLimit`) the metric is Error and the Rollout aborts. Use `len(result) > 0 && result[0] > 0.9` to make no data a failure instead.
> 3. Successful: dry-run results are ignored for the run phase. With a normal Inconclusive metric, the run is Inconclusive, because Inconclusive is worse than Successful in `analysisStatusOrder`, and the Rollout pauses.
> 4. Template arguments can use `valueFrom.secretKeyRef`, which the controller resolves with its own permissions from the AnalysisRun's namespace, and the value can be placed in a URL, query or header sent to any host the template names.
> 5. The pause condition is cleared while `controllerPause` stays true, so `needsNewAnalysisRun` sees an inconclusive current run and the controller creates a new background AnalysisRun, which starts measuring from scratch.
> 6. When the Rollout aborts, is fully promoted (including `promote --full`), does a fast rollback, or moves to another step (for example because someone ran `promote` while the analysis step was current). Cancellation sets `spec.terminate: true`, and the run ends Successful unless a metric had already failed.

## Exercises

1. Read `assessMetricStatus` and build a table for a metric with `count: 6`, `failureLimit: 1`, `consecutiveSuccessLimit: 3`: for each of five measurement sequences you invent, predict the final phase.
2. Rewrite the `http-success-rate` template for Datadog with the v2 API, handling the `nil` result explicitly. Decide whether "no traffic" should pass or fail for a canary at 10% weight, and justify it.
3. Design the RBAC for a multi-tenant cluster where tenants may write AnalysisTemplates but must not be able to read each other's Secrets or run arbitrary Pods. Which providers would you forbid, and how would you enforce that without a code change (admission policy, NetworkPolicy, namespaces)?
4. Take a manual `pause: {}` gate from one of your own rollouts and write down the three numbers you actually look at. Turn them into metrics with both conditions, and decide which of them should start as dry-run.

## What changed in your mental model?

Before: analysis is "Argo checks Prometheus and rolls back if it looks bad". After: analysis is a precise state machine. Each measurement is Successful, Failed, Inconclusive or Error by explicit rules; limits count with "greater than"; the worst metric wins; and the Rollout reacts to exactly three outcomes. The interesting design work is in what "no data" means, where to put the gap between success and failure, and who is allowed to write templates that run with the controller's reach.

## Can you explain this to a teammate?

A teammate's canary was aborted with "Metric \"success-rate\" assessed Error due to consecutiveErrors (5) > consecutiveErrorLimit (4)" although the new version looked fine. Explain in two minutes what that message means, the two most likely causes, and how to change the template so the same situation is handled deliberately.

## Red-team this design

> A platform team publishes one ClusterAnalysisTemplate per provider for all tenants. The Prometheus one has only a `successCondition: result[0] >= 0.95` and no `count`. The Web one takes the URL as an argument and passes a tenant's API token from `secretKeyRef`. Tenants may create AnalysisTemplates in their namespaces to customise checks, including Job metrics. Dry-run is used with `metricName: latency` to trial latency metrics. The controller has unrestricted egress.

What can go wrong?

> [!success]- Discussion
> - **Empty results become errors.** `result[0]` on no data errors; five in a row abort perfectly healthy canaries during quiet hours. Handle `len(result) == 0` deliberately.
> - **No `count` in a step analysis** means the step never finishes on its own; the run measures until it fails. In background analysis that is fine, in a step it is a stuck rollout.
> - **URL from an argument plus a secret header.** Anyone who controls the argument (any tenant using the template) can send their namespace's token to any host, and the controller's unrestricted egress lets them reach internal services and cloud metadata. Fix the URL in the template; restrict egress.
> - **Tenant AnalysisTemplates with Job metrics** let tenants run Pods through the controller with any service account in their namespace. Restrict providers by admission policy, or accept it explicitly.
> - **Tenant templates can read namespace Secrets** through `secretKeyRef`. That is fine only if tenants may already read their own Secrets.
> - **`metricName: latency`** is unanchored and also turns `latency-p50`, `db-latency` and others into dry-run, silently disabling real gates. Anchor the expression.

## Common interview and system-design question

*"How would you automate the go or no-go decision for a canary release?"* A strong answer defines the signals (error rate, latency, saturation, business metrics), how each is measured for the canary only (canary Service, pod hash, or a baseline comparison), and the decision rules: thresholds with a gap for human judgement, how many bad samples are tolerated, how long to observe, and what "no data" means. It distinguishes provider errors from bad results, explains why the first deployment is not covered, and treats the analysis definitions as privileged configuration because they run with the controller's credentials and network reach. Strong candidates mention trialling new metrics in dry-run and comparing against a baseline rather than a fixed threshold when traffic varies.

## What to build next

Read [[07 - Experiments]] to run a baseline next to the canary and compare them with analysis, then [[08 - Rollouts with Argo CD]] to see how analysis outcomes show up in Argo CD's health and sync status.

**Next:** [[07 - Experiments]]
