#kubernetes #scheduling #ecosystem

# Autoscaling Pods - HPA, VPA and KEDA

> [!abstract] What you will learn
> - The Horizontal Pod Autoscaler's calculation, step by step, so that you can predict the replica count from the metrics by hand.
> - Which pods are counted, ignored or guessed at, and why the same load can give a smaller scale-up than the formula suggests.
> - How the five metric types differ, and why the choice between `Value` and `AverageValue` decides whether a queue scaler works or runs away.
> - How tolerance, stabilization windows, scaling policies and the minimum and maximum act on a proposal, in which order, over time.
> - Scaling to zero: what Kubernetes v1.38 does by itself, and what still needs KEDA.
> - How the Vertical Pod Autoscaler turns usage history into requests, and what each update mode does to running pods.
> - Why the Horizontal and the Vertical Pod Autoscaler must not act on the same resource metric, shown with numbers.
> - How KEDA divides the work with the Horizontal Pod Autoscaler, and how to find which half is stuck.

## Summary

There are two ways to give a workload more capacity: more pods, or bigger pods. Kubernetes and its ecosystem automate both.

- The **Horizontal Pod Autoscaler (HPA)** changes the *number* of pods. It is built in: an API kind, `HorizontalPodAutoscaler`, and a controller in `kube-controller-manager`. About every 15 seconds it compares a metric with a target and writes a new `spec.replicas` to the workload.
- The **Vertical Pod Autoscaler (VPA)** changes the *size* of pods, that is, their CPU and memory requests and limits. It is an add-on with its own custom resource. It learns from usage history, which takes hours to days, not seconds.
- **KEDA** (Kubernetes Event-Driven Autoscaling) is an add-on that *feeds* the HPA. It reads event sources such as message queues, creates an HPA for you, and itself handles the step between zero and one replica.

The heart of the HPA is one line:

```text
desired = ceil( pods counted x current metric / target metric )
```

Everything else in the controller protects you from the ways in which this line can be wrong: metrics that are missing, pods that are still starting, noise, sudden peaks, and values outside the range that you allow.

All three only change numbers in API objects. If the new pods do not fit on the existing nodes, they stay `Pending` until something adds nodes. That is the subject of [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

This file describes Kubernetes v1.38.0, Vertical Pod Autoscaler 1.8.1, KEDA 2.21.2 and metrics-server v0.9.2.

| Project | Kubernetes versions its documentation lists | v1.38 listed? |
|---|---|---|
| Vertical Pod Autoscaler 1.8.x | 1.36 to 1.38 | Yes |
| KEDA 2.21 | 1.34 to 1.36 (tested) | Not yet |
| metrics-server 0.9.x | 1.34 and later | Yes |

## Choosing between them

| Question | HPA | VPA | KEDA |
|---|---|---|---|
| What changes | `spec.replicas` of the target | Requests and limits of the *pods* | `spec.replicas`, mostly through an HPA |
| Reacts within | Seconds to minutes | Minutes, based on days of history | Seconds to minutes |
| Needs | A metrics API | metrics-server, and its own three components | Its own components and access to the event source |
| Can reach zero | Yes, with an Object or External metric | No | Yes |
| Fits | Stateless services, workers | Workloads that cannot add replicas; finding correct requests | Queue and event consumers, schedules |
| Does not fit | A workload that cannot share its load | Sudden load peaks | Plain CPU scaling (the HPA alone is enough) |

A DaemonSet has no replica count, so an HPA cannot target it ([[06 - DaemonSets]]). A VPA can, because it needs only the pods.

## The Horizontal Pod Autoscaler

### The object

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: web
  namespace: shop
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: web
  minReplicas: 3
  maxReplicas: 30
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 60
```

Read it as: keep the average CPU usage of the pods of Deployment `web` at 60% of their CPU *request*, with 3 to 30 replicas.

| Field | Default | Notes |
|---|---|---|
| `minReplicas` | 1 | 0 is allowed with an Object or External metric (see "Scaling to and from zero") |
| `maxReplicas` | None, required | At least 1, and not below `minReplicas` |
| `metrics` | CPU at 80% utilization | Several entries are allowed. The highest result wins |
| `behavior` | Unset | Limits speed and adds stabilization |

`autoscaling/v2` is the current stable version. `autoscaling/v1` can express only a CPU percentage. Reading a `v2` object as `v1` keeps the rest in annotations.

### The scale subresource: how it can target anything

The controller does not know what a Deployment is. It reads and writes the target's **`scale` subresource**, a small object with three values that matter:

| Value | Meaning | For a Deployment |
|---|---|---|
| `spec.replicas` | Desired count | `spec.replicas` |
| `status.replicas` | Count that exists | `status.replicas`, all revisions together |
| `status.selector` | Which pods belong to it | `spec.selector` |

Any kind with this subresource can be a target, including a custom resource that declares it ([[01 - Custom Resources and CRDs]]). This is why the HPA's role allows `get` and `update` on `*/scale` in every API group and nothing more on the workloads.

Two consequences follow:

- **Pods are found by label, not by owner.** Every pod in the namespace that matches the selector is counted, including pods of another Deployment or a Job with the same labels. If two HPAs select the same pods, both stop with the condition reason `AmbiguousSelector`.
- **A rollout is included.** Old and new pods are averaged together. The Deployment controller splits the count over its ReplicaSets ([[04 - ReplicaSets and Deployments]]).

A proposal to count only pods that the target owns exists (KEP-5325). It is not in the v1.38.0 API.

### The control loop

```mermaid
sequenceDiagram
  participant H as "HPA controller (kube-controller-manager)"
  participant A as "API server"
  participant M as "Metrics API provider (for example metrics-server)"
  participant D as "Deployment controller"
  Note over H: "work queue: 15 s after the last pass, or at once on a spec change"
  H->>A: "GET deployments/web/scale"
  A-->>H: "spec.replicas, status.replicas, selector"
  H->>A: "LIST PodMetrics by selector"
  A->>M: "proxied by the aggregation layer"
  M-->>H: "usage per container, timestamp, window"
  Note over H: "for each metric: proposal; take the highest"
  Note over H: "stabilize, limit the rate, clamp to min and max"
  H->>A: "UPDATE deployments/web/scale (only if the count changes)"
  H->>A: "UPDATE HPA status (only if it changed)"
  A-->>D: "watch: Deployment changed"
```

The settings are flags of `kube-controller-manager` and apply to the whole cluster:

| Flag | Default | Meaning |
|---|---|---|
| `--horizontal-pod-autoscaler-sync-period` | 15s | Wait between two passes for one HPA |
| `--concurrent-horizontal-pod-autoscaler-syncs` | 5 | HPAs processed in parallel |
| `--horizontal-pod-autoscaler-tolerance` | 0.1 | Ignore ratios within 10% of 1.0 |
| `--horizontal-pod-autoscaler-downscale-stabilization` | 5m | Default scale-down window |
| `--horizontal-pod-autoscaler-cpu-initialization-period` | 5m | Period in which CPU samples of a starting pod are treated with care |
| `--horizontal-pod-autoscaler-initial-readiness-delay` | 30s | Period in which readiness changes count as part of the start |

On a managed control plane you usually cannot set these. The `behavior` field covers tolerance and the scale-down window per HPA. A period per HPA is only a proposal (KEP-6003), and the field is not in v1.38.0.

Details that matter in practice (derived from `horizontal.go` and `rate_limiters.go`):

- **The 15 seconds start when a pass ends.** The real interval is 15 seconds plus the time the pass took and the time spent waiting for one of the five workers. With 1,000 HPAs, five workers keep up only if one pass takes at most 5 x 15 s / 1,000 = 75 ms. A slow metrics API therefore slows down *all* HPAs. (My arithmetic.)
- **A new or changed HPA is processed at once.** This is new in v1.37. It relies on `metadata.generation`, which increases only when the spec changes (gate `HPAGeneration`, stable in v1.38). A status update does not cause an immediate pass, which prevents the controller from waking itself in a loop.
- **History is only in memory.** Past recommendations and past scaling events are lost when the controller restarts or another instance becomes leader. On its first pass the new leader records the current replica count as a recommendation. Scale-down therefore waits for a full window again, which is the safe direction. Rate limits over a period start from zero, which is not. KEP-853 names persistence as a non-goal.

### The metrics APIs it reads

The controller does not contact Prometheus or a node. It asks up to three API groups. Each is served by an add-on that you install, through the aggregation layer, which lets the API server pass a group on to another server ([[01 - API Aggregation and Other Extension Points]]).

| API group | Metric types | Usual provider |
|---|---|---|
| `metrics.k8s.io` | `Resource`, `ContainerResource` | metrics-server |
| `custom.metrics.k8s.io` | `Pods`, `Object` | An adapter, for example for Prometheus |
| `external.metrics.k8s.io` | `External` | An adapter, or KEDA |

- **metrics-server is not part of a bare cluster.** Without it, a CPU HPA does nothing. Version 0.9 collects from the kubelets every 15 seconds. CPU is a rate over a window; memory is the working set at one moment. The pipeline is described in [[02 - Metrics and Monitoring]].
- **The HPA needs `v1beta1`.** `metrics.k8s.io/v1` has been stable since v1.37, but the HPA still reads only `metrics.k8s.io/v1beta1`. A provider that dropped `v1beta1` would stop every CPU HPA.
- **One provider per group and version.** An `APIService` object points a group version to one service. Two adapters for `external.metrics.k8s.io` cannot both be registered.

### The five metric types

| Type | Measures | Target types | Compared value |
|---|---|---|---|
| `Resource` | CPU or memory of whole pods | `Utilization`, `AverageValue` | Percent of request, or average usage |
| `ContainerResource` | CPU or memory of one named container | `Utilization`, `AverageValue` | The same, for that container |
| `Pods` | A custom metric that each pod has | `AverageValue` | Average over pods |
| `Object` | One metric of another object, for example requests per second of an Ingress | `Value`, `AverageValue` | The value, or the value divided by the number of pods |
| `External` | A metric from outside the cluster, for example queue length | `Value`, `AverageValue` | The same. Several matching series are added up |

**Utilization is relative to the request, not to the limit or the node.** A container that requests 100m and uses 250m has a utilization of 250%. If you change the request, you change the scaling point ([[08 - Resource Requests, Limits and Quality of Service]]). The controller uses the pod-level request if one is set. Otherwise it adds up the requests of the regular and sidecar containers. If one of them has no request for the resource, the utilization is undefined and this metric fails.

**`ContainerResource` avoids dilution.** With `Resource`, an idle sidecar with a large request hides a busy application container. `ContainerResource` looks at one container and has been stable since v1.30.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: web
  namespace: shop
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: web
  minReplicas: 3
  maxReplicas: 30
  metrics:
    - type: ContainerResource
      containerResource:
        name: cpu
        container: web
        target:
          type: Utilization
          averageUtilization: 60
    - type: Object
      object:
        describedObject:
          apiVersion: networking.k8s.io/v1
          kind: Ingress
          name: web
        metric:
          name: requests-per-second
        target:
          type: AverageValue
          averageValue: "200"
```

> [!warning] Renaming a container that an HPA watches
> The documentation tells you to list the old and the new container name as two metrics during the rollout. In v1.38.0, a `Utilization` target fails as soon as *any* selected pod lacks the container, so with a mix of old and new pods both metrics fail and scaling stops until the rollout ends. Raise `minReplicas` first if you expect load. See "Where the docs and the code differ".

### `Value` or `AverageValue`

This choice causes more wrong HPAs than any other. The two use different formulas (derived from `replica_calculator.go`):

| Target | Formula | Right for |
|---|---|---|
| `AverageValue` | `ceil( total / target )` | A *total* that pods share: queue length, requests per second over all pods |
| `Value` | `ceil( ready pods x value / target )` | A *level* that falls when pods are added: latency, age of the oldest message |

`AverageValue` does not depend on how many pods run now. `Value` multiplies by the number of ready pods. If you use `Value` for a queue length that does not fall at once, each pass multiplies again. With 60 messages, a target of 30 and 2 pods, the ratio is 60 / 30 = 2, so the proposal is 4, then 8, then 16, while `AverageValue` says 2 and stays there.

**A metric must fall when pods are added.** The API reference states this condition. A total number of requests per second in `Value` mode does not fulfil it: more pods do not reduce the total.

## The algorithm in detail

### Step 1: sort the pods

For per-pod metrics, the controller puts each selected pod into one group. The groups follow the documentation; the exact conditions are from `groupPods` in `replica_calculator.go`.

| Group | Which pods | Used how |
|---|---|---|
| Ignored | Being deleted, `Failed` or `Succeeded` | Not at all |
| Not yet ready | `Pending`, for every metric. For CPU also the starting pods described below | Left out at first. Counted as 0 for a scale-up |
| Missing | Running, but the metrics API has no value | Left out at first. Then a cautious guess |
| Counted | All others | Their real value |

When is a running pod "not yet ready" for CPU?

- **In the first 5 minutes after its start:** if it is not Ready, or if its latest sample began before it became Ready. The sample must cover only time after readiness.
- **After 5 minutes:** only if it is not Ready and its last readiness change was within 30 seconds of its start. In effect: it has never been ready.

The reason is the start-up peak. Many programs use much CPU while they load or compile. Without this rule, new pods would look overloaded and cause still more pods.

Two edges are worth knowing. A pod that was ready and becomes unready after ten minutes is *counted*, with its real CPU. And the rule applies only to CPU: for memory and custom metrics, a running pod counts even while it is not ready.

### Step 2: the first ratio

```text
ratio = current / target       (over the counted pods only)
```

For `Utilization`, *current* is the sum of usage divided by the sum of requests, as a whole percentage with the fraction cut off. It is weighted by request; it is not the average of the pods' percentages. For `AverageValue` it is the sum divided by the number of pods.

### Step 3: correct for missing and starting pods

If no pod is missing, and there is no scale-up with starting pods, the proposal is `ceil( ratio x counted pods )`, and step 4 applies directly.

Otherwise the controller fills the gaps with the *cautious* assumption and calculates again:

| First ratio says | Missing pods are assumed to use | Starting pods are assumed to use |
|---|---|---|
| Scale up (above 1) | 0 | 0 |
| Scale down (below 1) | 100% of the target | Left out |

For a missing pod in a scale-down with a `Utilization` target, v1.38.0 is even more careful than the documentation says; see "Where the docs and the code differ".

The new ratio is then multiplied by the number of pods *including* the filled ones. If the new ratio is within tolerance, or points in the other direction, nothing happens. Guesses may reduce a change, but never cause or reverse one. That is the invariant of this step.

This is also how the HPA avoids double reactions. Pods that it created a moment ago are part of the calculation with a usage of 0. They already count as coming capacity.

`status.currentMetrics` shows the *first* value, without the correction. If the displayed percentage does not explain the replica count, look for starting or missing pods.

### Step 4: tolerance

If the ratio is within the tolerance around 1.0, the proposal is the current count. The default of 0.1 means that nothing happens from 0.9 to 1.1. For a 60% target, that is 54% to 66%.

Tolerance protects against noise. It costs precision: with 200 replicas, 10% is 20 pods. Since v1.37 it can be set for each HPA and direction in a stable field (KEP-4951, gate `HPAConfigurableTolerance`, locked on):

```yaml
behavior:
  scaleUp:
    tolerance: 0.05
  scaleDown:
    tolerance: 0.15
```

Small workloads have a natural extra tolerance because of rounding up. To go from 3 to 2 replicas, the ratio must fall to 2/3 or lower. To go from 2 to 1, it must fall to 1/2.

### Step 5: several metrics

Each metric gives its own proposal, and the **highest wins**. The reason is safety: every metric describes a resource that can run out, and the workload needs enough pods for the scarcest.

If some metrics fail, the result depends on the direction:

- Another metric asks for a scale-up: it happens.
- The remaining metrics ask for a scale-down: it is skipped. The failing metric might have needed the pods.
- All fail: nothing changes. The replica count stays where it is, also under full load.

There is no fallback count in the HPA. KEP-5679 proposes one for external metrics, but it is not in the v1.38.0 API. KEDA has one.

### Step 6: stabilization

The controller remembers its raw proposals. A **stabilization window** looks back over them and takes the most careful one:

| Direction | Default window | Uses from the window |
|---|---|---|
| Scale down | 300 s | The *highest* proposal |
| Scale up | 0 s, none | The *lowest* proposal |

A scale-down therefore needs 5 minutes in which *every* proposal was lower. One short peak starts the wait again. The maximum window is 3,600 seconds.

The defaults differ because the costs differ. Too few pods hurt users now; too many cost some money.

### Step 7: rate policies

A **policy** limits how far the count may move within a period. The defaults, as documented:

```yaml
behavior:
  scaleDown:
    stabilizationWindowSeconds: 300
    policies:
      - type: Percent
        value: 100
        periodSeconds: 15
  scaleUp:
    stabilizationWindowSeconds: 0
    selectPolicy: Max
    policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
```

So by default the count can double or grow by 4 pods, whichever is more, every 15 seconds. Downwards the only brake is the window. (Without any `behavior` field, v1.38.0 uses an older rule that differs slightly for 1 to 3 replicas; see "Where the docs and the code differ".)

How a limit is calculated (derived from `calculateScaleUpLimitWithScalingRules`):

1. Take the current count and undo all changes this HPA made within `periodSeconds`. The result is the count at the start of the period.
2. For each policy, apply `value` to that count. For scale-up, percentages are rounded up. For scale-down, the *remaining* count is rounded down.
3. `selectPolicy: Max` (the default) takes the policy that allows the largest change. `Min` takes the smallest. `Disabled` forbids this direction.

The period slides. It is not a clock that resets each minute. `periodSeconds` can be at most 1,800.

You can set single fields only. As soon as `behavior` exists, the API server fills the missing parts with the defaults. For the scale-down window, the controller uses its own flag.

### Step 8: minimum and maximum

The result is limited to `minReplicas` and `maxReplicas`. The condition `ScalingLimited` tells you when a limit was active.

There is a shortcut *before* all steps. If the current count is already above `maxReplicas` or below `minReplicas`, the controller moves it to the limit at once. It reads no metric and applies no window or policy (derived from `reconcileAutoscaler`).

> [!warning] Lowering `maxReplicas` acts at once
> If 40 pods run and you change `maxReplicas` to 10, the next pass writes 10. The stabilization window and the scale-down policies do not slow it down, and a PodDisruptionBudget does not apply, because a scale-down is not an eviction ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

### The order in one picture

```mermaid
flowchart TD
  A["Read scale"] --> Z{"replicas = 0?"}
  Z -- "yes, not scaled down by the HPA" --> OFF["ScalingDisabled: do nothing"]
  Z -- "no" --> R{"outside min..max?"}
  R -- "yes" --> W["write min or max at once"]
  Z -- "yes, scaled down by the HPA" --> M
  R -- "no" --> M["proposal per metric (steps 1 to 4)"]
  M --> X["highest proposal; skip if a metric failed and it would go down"]
  X --> S["stabilization window"]
  S --> P["rate policies"]
  P --> C["min and max"]
  C --> Q{"changed?"}
  Q -- "yes" --> W2["UPDATE scale, event SuccessfulRescale"]
  Q -- "no" --> N["update status only"]
```

## Scaling to and from zero

CPU and memory exist only while a pod runs. At zero there is nothing to measure, so an HPA on CPU could never come back. An Object or External metric, such as a queue length, exists without pods. `minReplicas: 0` is therefore accepted only if at least one metric has type `Object` or `External`.

**State in v1.38:** beta, on by default since v1.37 (gate `HPAScaleToZero`, KEP-2021). The gate must be on in both `kube-apiserver`, which accepts the 0, and `kube-controller-manager`, which acts on it.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order-worker
  namespace: shop
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-worker
  minReplicas: 0
  maxReplicas: 30
  metrics:
    - type: External
      external:
        metric:
          name: queue_messages_ready
          selector:
            matchLabels:
              queue: orders
        target:
          type: AverageValue
          averageValue: "20"
```

### Paused or idle?

`replicas: 0` had a meaning before this feature: a person set it to pause the HPA. Now the HPA can write it too. A status condition tells the two cases apart:

| Condition `ScaledToZero` | Who set 0 | What the HPA does |
|---|---|---|
| `True` | The HPA | Keeps reading Object and External metrics, and scales up when they ask for it |
| `False` or absent | A person or another tool | Nothing. `ScalingActive` is `False` with reason `ScalingDisabled` |

> [!warning] A target that starts at zero stays at zero
> If you create the Deployment with `replicas: 0`, the HPA never scaled it down and does not wake it, even with `minReplicas: 0`. KEP-2021 names this trap. Start with at least 1 replica.

From zero, the tolerance is skipped, because there is no current average. The proposal is `ceil( total / target )`, so one message is enough for one pod.

Before you switch the gate off or downgrade, set `minReplicas` to 1 or more *and* scale every target that is at zero to at least 1. Otherwise the older controller treats zero as a pause.

A Service does not hold requests while there are no pods ([[04 - Services and EndpointSlices]]). Scale to zero fits work that waits in a queue. HTTP traffic needs a component in front that buffers it.

## The Vertical Pod Autoscaler

### Why it exists

Requests are usually a guess. Too high, and nodes stand half empty while the scheduler calls them full. Too low, and pods are throttled or killed. The VPA measures instead of guessing.

It is not part of Kubernetes. You install three Deployments, a custom resource definition for `VerticalPodAutoscaler` (`autoscaling.k8s.io/v1`), and a webhook.

```mermaid
flowchart LR
  MS["metrics-server"] --> R["recommender"]
  R -- "writes status.recommendation" --> V["VerticalPodAutoscaler"]
  R <--> CP["VerticalPodAutoscalerCheckpoint (history)"]
  V --> U["updater"]
  U -- "evicts, or patches pods/resize" --> P["running pods"]
  V --> AC["admission controller (mutating webhook)"]
  AC -- "sets requests and limits at creation" --> NP["new pods"]
```

| Component | Loop | Job |
|---|---|---|
| Recommender | Every minute | Reads usage, keeps the history, writes the recommendation |
| Updater | Every minute | Finds pods whose requests are too far off, and evicts or resizes them |
| Admission controller | On each pod creation | Writes the recommended values into the new pod |

**The Deployment is never changed.** Its template keeps your original requests. Only the pods differ. If you look for the VPA's values, look at a pod. If the VPA is removed, the next new pods have the template's values again.

### The object

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: web
  namespace: shop
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: web
  updatePolicy:
    updateMode: InPlaceOrRecreate
    minReplicas: 2
  resourcePolicy:
    containerPolicies:
      - containerName: web
        controlledResources: ["memory"]
        controlledValues: RequestsAndLimits
        minAllowed:
          memory: 128Mi
        maxAllowed:
          memory: 2Gi
      - containerName: "*"
        mode: "Off"
```

| Field | Default | Meaning |
|---|---|---|
| `updateMode` | `Recreate` | See the table of modes |
| `updatePolicy.minReplicas` | 2 (updater flag `--min-replicas`) | Below this number of live pods, the updater leaves them alone |
| `controlledResources` | CPU and memory | What to recommend |
| `controlledValues` | `RequestsAndLimits` | Limits are scaled by the same factor as requests. `RequestsOnly` leaves limits as they are, and caps the request at the limit |
| `minAllowed`, `maxAllowed` | None | Bounds per container |
| `mode` | `Auto` | `Off` excludes the container |

Containers without an entry are managed too. The entry `"*"` with `mode: "Off"` turns that around. The VPA handles only `spec.containers`. It does not support init containers, and so no native sidecars either ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]).

### How the recommendation is made

The recommender keeps a histogram for each container name and target, so all replicas share one history. Old samples lose half their weight every 24 hours.

- **CPU:** every usage sample goes into the histogram.
- **Memory:** only the *peak* of each 24-hour interval counts, over 8 intervals. Memory is treated by its peak because a shortage kills, while a CPU shortage only slows down.

From this come three values. They are the defaults of the recommender's flags:

| Value | Percentile | Then | Purpose |
|---|---|---|---|
| `target` | 90th | + 15% margin | What new pods get |
| `lowerBound` | 50th | + 15%, times a confidence factor | Below it, the updater acts |
| `upperBound` | 95th | + 15%, times a confidence factor | Above it, the updater acts |

With N days of history, the upper bound is multiplied by `1 + 1/N` and the lower bound by `(1 + 0.001/N)^-2`. With 12 hours of data, the upper bound is three times as high; after 7 days, 1.14 times. A short history gives a wide range, so a new VPA does not shrink pods because of one quiet morning. The lower bound narrows within an hour. The VPA is quick to help a starving pod and slow to take away.

Three more rules:

- **A floor for each pod:** 25m CPU and 250Mi memory, divided by the number of containers. A single small container that uses 40Mi still gets 250Mi. Lower it with the flags `--pod-recommendation-min-cpu-millicores` and `--pod-recommendation-min-memory-mb`.
- **OOM kills count as usage.** After an out-of-memory kill, a sample is added that is the larger of "memory + 100Mi" and "memory x 1.2", where memory is the larger of the request and the recent peak. Without this, a container that always dies at its limit would never show that it needs more.
- **`uncappedTarget`** shows the value before `minAllowed` and `maxAllowed`. If it differs from `target`, your bounds are active.

### Update modes

| Mode | New pods | Running pods | State in 1.8.1 |
|---|---|---|---|
| `Off` | Unchanged | Unchanged. Only the recommendation is written | Stable |
| `Initial` | Get the values | Unchanged | Stable |
| `Recreate` (default) | Get the values | Evicted, and replaced by their controller | Stable |
| `InPlaceOrRecreate` | Get the values | Resized in place. Evicted if that fails | GA since 1.6.0 |
| `InPlace` | Get the values | Resized in place. Never evicted | Alpha since 1.7.0, needs the VPA feature gate `InPlace` on updater and admission controller |
| `Auto` | As `Recreate` | As `Recreate` | Deprecated since 1.4.0 |

### When the updater acts

It selects a pod if one of these is true:

1. A request is outside the range from `lowerBound` to `upperBound`, or is missing.
2. The pod is older than 12 hours, and the sum of the relative differences to the target is at least 10%.
3. A container was OOM-killed within 10 minutes of its start, and the last 10 minutes contain that kill.

Then it protects availability. It disturbs at most half of the configured replicas at a time (`--eviction-tolerance`, 0.5, rounded down; if that gives 0, one pod at a time). It evicts through the eviction API, so PodDisruptionBudgets hold. And it stops completely if the admission controller has not renewed its Lease within a minute. Otherwise it would evict pods that come back with their old values, again and again.

**With one replica, nothing happens by default**, because `--min-replicas` is 2. This is a common surprise: a recommendation is there, but the pod never changes. `updatePolicy.minReplicas: 1` allows it, with a gap in service for each eviction.

`updatePolicy.evictionRequirements` limits evictions further. For example, `changeRequirement: TargetHigherThanRequests` for memory evicts only to grow.

### In-place updates

In the two in-place modes, the updater patches the pod's `resize` subresource. The kubelet then changes the cgroup limits of the running container. How that works, and what `resizePolicy`, `Deferred` and `Infeasible` mean, is in [[08 - Resource Requests, Limits and Quality of Service]]. Kubernetes v1.38 always has this feature. The gate `InPlacePodVerticalScaling`, which the VPA documentation tells you to enable, no longer exists, and setting it would stop the component.

| The resize is | `InPlaceOrRecreate` | `InPlace` |
|---|---|---|
| Rejected by the API server, for example because the QoS class would change | Evict | Wait |
| `Infeasible` on this node | Evict | Remember it. Try again only when a recommendation is lower |
| `Deferred`: no room now | Evict after 5 minutes | Wait |
| In progress | Evict after 1 hour | Wait |

An eviction in the first mode still obeys the replica checks and the disruption budget. A resize itself is not an eviction, so the API server does not check a PodDisruptionBudget for it. The updater applies its own replica check instead, unless you set `--in-place-skip-disruption-budget`.

In-place does not mean without effect. A container with `resizePolicy` `RestartContainer` restarts, and a program that read its memory limit at start does not notice the new one.

### HPA and VPA together

The VPA documentation is clear: do **not** use both on the same resource metric, CPU or memory. The reason is a feedback loop. A `Utilization` target is a percentage of the request, and the VPA changes the request. Example 6 shows the result.

| Combination | Works? |
|---|---|
| HPA on CPU, VPA on CPU | No |
| HPA on CPU, VPA with `controlledResources: ["memory"]` | Yes, documented |
| HPA on custom or external metrics, VPA on CPU and memory | Yes, documented |
| HPA on CPU, VPA in mode `Off` as a source of advice | Yes: nothing is applied |

## KEDA

### What it adds

The HPA can use a queue length only if somebody serves it through `external.metrics.k8s.io`. KEDA is such a server with about 80 built-in connectors, called **scalers**, for message brokers, databases, cloud services, Prometheus, schedules and more. You describe a trigger, and KEDA does the rest.

| Component | Job |
|---|---|
| `keda-operator` | Watches KEDA's objects, creates and updates the HPA, queries the scalers, scales between 0 and 1 |
| `keda-metrics-apiserver` | Serves `external.metrics.k8s.io` and passes the HPA's questions to the operator |
| `keda-admission-webhooks` | Rejects mistakes, for example two scalers for one workload |

### ScaledObject: two phases

```yaml
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: orders-queue
  namespace: shop
spec:
  secretTargetRef:
    - parameter: host
      name: orders-queue
      key: host
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: order-worker
  namespace: shop
spec:
  scaleTargetRef:
    name: order-worker
  minReplicaCount: 0
  maxReplicaCount: 30
  pollingInterval: 30
  cooldownPeriod: 300
  fallback:
    failureThreshold: 3
    replicas: 6
  triggers:
    - type: rabbitmq
      metadata:
        queueName: orders
        mode: QueueLength
        value: "20"
        activationValue: "0"
      authenticationRef:
        name: orders-queue
```

```mermaid
sequenceDiagram
  participant Q as "Queue"
  participant K as "keda-operator"
  participant S as "keda-metrics-apiserver"
  participant H as "HPA controller"
  participant D as "Deployment order-worker"
  Note over K,D: "phase 1, activation: 0 to 1"
  K->>Q: "every pollingInterval (30 s): length?"
  Q-->>K: "95, above activationValue"
  K->>D: "UPDATE scale: 0 to 1"
  Note over H,D: "phase 2, scaling: 1 to N"
  H->>S: "every 15 s: external metric"
  S->>K: "gRPC"
  K->>Q: "length?"
  Q-->>H: "95"
  H->>D: "UPDATE scale: 1 to 4, then 5"
```

**Activation, 0 to 1 and back, belongs to KEDA.** The trigger is active when the metric is *greater than* `activationValue`, by default 0. When no trigger has been active for `cooldownPeriod` (300 s), KEDA sets the target to 0 directly, from whatever count it has.

**Scaling, 1 to N, belongs to the HPA.** KEDA creates an HPA named `keda-hpa-<name>`. Its `minReplicas` is at least 1, even if `minReplicaCount` is 0. At zero replicas, this HPA reports `ScalingDisabled`. That is correct and not a fault: KEDA uses the old rule that an HPA leaves a target alone when somebody else set it to 0.

So the parts of this file fit together: everything about tolerance, windows, policies and limits also applies to KEDA's HPA. You set them under `advanced.horizontalPodAutoscalerConfig.behavior`.

| Field | Default | Meaning |
|---|---|---|
| `minReplicaCount` | 0 | Lower bound |
| `maxReplicaCount` | 100 | Upper bound |
| `pollingInterval` | 30 s | How often KEDA itself asks, which matters mainly at zero |
| `cooldownPeriod` | 300 s | Only for the step to zero |
| `idleReplicaCount` | Unset | Only 0 works: idle at 0, but start with `minReplicaCount` |
| `metricType` in a trigger | `AverageValue` | As in the HPA. `cpu` and `memory` triggers use `Utilization` or `AverageValue` |
| `useCachedMetrics` in a trigger | `false` | Answer the HPA from the last poll instead of asking the source |

> [!warning] Two thresholds can contradict each other
> With `value: "10"` and `activationValue: "50"`, 40 messages do not activate the workload. It goes to zero, although the HPA would want 4 pods. The messages wait.

- **`fallback`** covers the gap named in step 5. When a scaler has failed more than `failureThreshold` times in a row, KEDA reports an invented value that leads the HPA to `replicas`. It is not available for `cpu` and `memory` triggers.
- **Pausing:** the annotation `autoscaling.keda.sh/paused: "true"` stops scaling at the current count. KEDA deletes the HPA while paused.
- **CPU triggers** go to metrics-server, not through KEDA. Alone, they cannot scale to zero.
- **Do not add your own HPA** for the same target. KEDA's webhook rejects a ScaledObject for a workload that already has one, unless you hand the HPA over with `scaledobject.keda.sh/transfer-hpa-ownership`.

### ScaledJob: one Job per piece of work

Scaling down a Deployment can stop a pod in the middle of a three-hour task. The HPA does not choose the victim, the ReplicaSet controller does. For long tasks, KEDA has a second kind. A **ScaledJob** creates Jobs ([[07 - Jobs and CronJobs]]) that each take some work and end. There is no HPA and no scale-down.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledJob
metadata:
  name: video-encoder
  namespace: shop
spec:
  jobTargetRef:
    backoffLimit: 2
    template:
      spec:
        restartPolicy: Never
        containers:
          - name: encoder
            image: registry.example.com/encoder:3.1.0
  maxReplicaCount: 10
  pollingInterval: 30
  successfulJobsHistoryLimit: 5
  failedJobsHistoryLimit: 5
  scalingStrategy:
    strategy: accurate
  triggers:
    - type: rabbitmq
      metadata:
        queueName: videos
        mode: QueueLength
        value: "1"
      authenticationRef:
        name: videos-queue
```

At each poll, with `wanted = min( maxReplicaCount, ceil( length / value ) )`, KEDA creates:

| Strategy | New Jobs | Use when |
|---|---|---|
| `default` | wanted - running | The queue length *includes* messages in work |
| `accurate` | wanted - pending, within the maximum | The length *excludes* messages in work |
| `eager` | All free slots up to the maximum, but no more than wanted | Long Jobs should use every free slot |
| `custom` | A formula with your own deductions | None of these fits |

The wrong strategy creates too few or too many Jobs. Ask first whether your broker counts a message that a consumer holds but has not confirmed.

### Built-in scale to zero, or KEDA?

| | HPA with `minReplicas: 0` | KEDA |
|---|---|---|
| Extra components | An adapter for external metrics | KEDA, which is the adapter |
| Check at zero | Every 15 s | Every `pollingInterval` |
| Separate threshold for the first pod | No | `activationValue` |
| Fallback when the source fails | No | Yes |
| Jobs per message | No | ScaledJob |
| Stage | Beta | Released API version `v1alpha1` |

*Rule of thumb*: if you already run an adapter that serves the metric, the built-in way has fewer parts. If you need several sources, a fallback or Jobs, use KEDA. Do not run a second provider of `external.metrics.k8s.io` beside it.

## Worked examples

> [!info] How these examples were built
> All values are illustrative. Nothing was run on a cluster. The arithmetic follows `replica_calculator.go`, `utilization.go` and `horizontal.go` of Kubernetes v1.38.0, `estimator.go` and `recommender.go` of Vertical Pod Autoscaler 1.8.1, and `scale_scaledobjects.go` of KEDA 2.21.2. I repeated the HPA calculations with a small script that copies these rules.

### Example 1: the basic calculation

Deployment `web` has 4 ready pods. Each requests 500m CPU. The target is 60%, with 3 to 30 replicas. The pods use 420m, 460m, 400m and 440m.

```text
usage        = 420 + 460 + 400 + 440 = 1720m
requests     = 4 x 500               = 2000m
utilization  = 1720 / 2000           = 86%
ratio        = 86 / 60               = 1.433      outside 0.9 to 1.1
proposal     = ceil(1.433 x 4)       = ceil(5.73) = 6
rate limit   = double, or plus 4     = 8          6 is allowed
min and max  = 3 to 30               = 6
```

The controller writes 6 to the `scale` subresource and records `SuccessfulRescale` with `New size: 6; reason: cpu resource utilization (percentage of request) above target`. If the load stays the same and spreads evenly, each pod then uses 1720 / 6 = 287m, which is 57%.

### Example 2: tolerance and rounding

10 ready pods, target 60%:

| Utilization | Ratio | Default tolerance 0.1 | With `scaleUp.tolerance: 0.05` |
|---|---|---|---|
| 65% | 1.083 | stays 10 | ceil(10.83) = 11 |
| 66% | 1.100 | stays 10 | 11 |
| 67% | 1.117 | ceil(11.17) = 12 | 12 |
| 54% | 0.900 | stays 10 | stays 10 |
| 53% | 0.883 | ceil(8.83) = 9 | 9 |

The edges belong to the quiet zone. Because fractions of a percent are cut off, 66.9% counts as 66% and does not scale. And the first step after the zone is not one pod but two: tolerance suppresses small changes and does not make them smaller.

### Example 3: pods that are still starting

10 pods, request 500m, target 60%. Eight are ready and use 450m each. Two started 40 seconds ago and are not Ready.

```text
first ratio  : 8 x 450 / (8 x 500) = 90%    90 / 60 = 1.5     scale up
fill in      : the 2 starting pods use 0
second ratio : 3600 / (10 x 500)   = 72%    72 / 60 = 1.2     outside tolerance
proposal     : ceil(1.2 x 10)      = 12
```

A calculation without the correction gives 1.5 x 10 = 15. The controller knows that two pods are on their way.

Now change one thing: only 6 pods are ready at 450m, 2 are starting and 2 have no metrics.

```text
second ratio : 2700 / 5000 = 54%    54 / 60 = 0.9
```

The first ratio said *up*, the second is below 1. The controller does nothing. `kubectl get hpa` still shows 90% / 60%. This looks like a broken HPA and is correct: four of ten pods have not shown yet what they can carry.

### Example 4: missing metrics in a scale-down

10 pods. The target is `AverageValue: 300m`. Eight pods report 150m each, two report nothing.

```text
first ratio  : 150 / 300                       = 0.5     scale down
fill in      : the 2 missing pods use 300m, the target
second ratio : (8 x 150 + 2 x 300) / 10 = 180  180 / 300 = 0.6
proposal     : ceil(0.6 x 10)                  = 6
```

Without the correction the result would be ceil(0.5 x 8) = 4. Two pods that may be busy would have been removed from the calculation.

### Example 5: windows, policies and limits over time

The HPA has 3 to 30 replicas and this behavior. It starts with 10 pods.

```yaml
behavior:
  scaleUp:
    policies:
      - type: Percent
        value: 100
        periodSeconds: 60
      - type: Pods
        value: 5
        periodSeconds: 60
  scaleDown:
    stabilizationWindowSeconds: 120
    policies:
      - type: Percent
        value: 20
        periodSeconds: 60
```

A peak begins at 15 s and ends before 105 s. During the peak the metrics ask for 45 pods, afterwards for 12. Times are rounded to 15-second passes.

| Time | Raw proposal | After the window | Limit | Result | Why |
|---|---|---|---|---|---|
| 0 s | 10 | 10 | - | 10 | |
| 15 s | 45 | 45 | larger of 10 x 2 and 10 + 5 = 20 | **20** | `ScaleUpLimit` |
| 30 to 60 s | 45 | 45 | the period began with 20 - 10 = 10, so still 20 | 20 | The limit for this minute is used up |
| 75 s | 45 | 45 | 20 x 2 = 40, but the maximum is 30 | **30** | `TooManyReplicas` |
| 105 to 195 s | 12 | 30: the last 120 s still contain 45, so the count may not fall | - | 30 | `ScaleDownStabilized` |
| 210 s | 12 | 12 | 30 x 0.8 = 24 | **24** | `ScaleDownLimit` |
| 270 s | 12 | 12 | 24 x 0.8 = 19.2, down to 19 | **19** | `ScaleDownLimit` |
| 330 s | 12 | 12 | 19 x 0.8 = 15.2, down to 15 | **15** | `ScaleDownLimit` |
| 390 s | 12 | 12 | 15 x 0.8 = 12 | **12** | Done |

Three lessons:

- The peak needed 45 pods at 15 s. The workload got 20, and 30 after a minute more. A rate limit on scale-up is paid by users.
- The window remembers the *raw* 45, not the 30 that were allowed. Until 45 leaves the window, nothing shrinks.
- Window and policy add up: 120 s of waiting and then three more minutes in steps.

### Example 6: HPA and VPA on the same CPU

The load is constant: 1200m CPU, shared evenly. The HPA has a target of 60%. The VPA recommends usage plus 15% as the request. Assume that usage is steady, so that the 90th percentile equals the average, and that the two take turns.

| Pods | Usage per pod | New request from the VPA | Utilization | Ratio | HPA asks for |
|---|---|---|---|---|---|
| 4 | 300m | 345m | 86% | 1.433 | 6 |
| 6 | 200m | 230m | 86% | 1.433 | 9 |
| 9 | 133m | 153m | 86% | 1.433 | 13 |
| 13 | 92m | 106m | 86% | 1.433 | 19 |

It never ends before `maxReplicas`, although the load does not change. The VPA always makes the utilization 1 / 1.15 = 87%, whatever the number of pods is. The HPA always sees too much and adds pods. Neither has a fault. They work on the two halves of one fraction. (My derivation; real usage varies, and the 25m floor ends the shrinking at some point.)

### Example 7: a VPA recommendation

The histograms of container `web` after 2 days give, for CPU, 200m (50th percentile), 400m (90th) and 500m (95th), and for memory 600Mi (90th).

```text
target CPU     = 400m x 1.15                         = 460m
lowerBound CPU = 200m x 1.15 x (1 + 0.001/2)^-2      = about 230m
upperBound CPU = 500m x 1.15 x (1 + 1/2)             = about 863m
target memory  = 600Mi x 1.15                        = 690Mi
```

The pod requests 200m CPU with a limit of 400m. 200m is below `lowerBound`, so the updater acts on its next pass. With `RequestsAndLimits`, the ratio of limit to request, here 2, is kept: the new values are a request of 460m and a limit of 920m.

If the pod requested 800m, it would stay as it is for now: 800m is inside the range. After 7 days with the same percentiles, `upperBound` is 575m x 1.143 = 657m, and 800m is outside.

An OOM kill at a memory request of 512Mi adds a sample of the larger of 512 + 100 = 612Mi and 512 x 1.2 = 614.4Mi. If that sample determines the percentile, the target is 614.4 x 1.15 = about 707Mi.

### Example 8: KEDA wakes a worker

The ScaledObject `order-worker` from above, at 0 replicas, without `behavior`. 95 messages arrive. `value` is 20.

1. Within 30 seconds the operator polls the queue. 95 is greater than 0, so it writes 1 to the `scale` subresource and records the event `KEDAScaleTargetActivated`.
2. The next HPA pass sees 1 replica. The proposal is ceil(95 / 20) = 5. The rate limit for 1 replica is 4 without `behavior`. It writes 4.
3. 15 seconds later: 95 / (4 x 20) = 1.19, outside tolerance. It writes 5.
4. The workers empty the queue. The raw proposal is now 0, raised to the HPA's minimum of 1. The default window holds 5 replicas for 5 minutes.
5. The queue has been empty for `cooldownPeriod`, 300 seconds. The operator writes 0. The HPA sees 0 replicas and reports `ScalingDisabled`.

With 85 messages, step 3 would end differently: 85 / (4 x 20) = 1.06 is within tolerance, so it stays at 4. The formula alone would say 5.

## Good practice

### Documented

- **Remove `spec.replicas` from the manifest** of the target. Otherwise each apply resets the count. Do it with the documented handover, because a plain removal can scale to 1 ([[06 - Declarative Management and Server-Side Apply]]).
- **Set requests on every container, sidecars included,** if you use `Utilization` (Horizontal Pod Autoscaling page).
- **Keep start-up CPU out of the metrics.** Use a `startupProbe`, or a readiness probe that passes only after the peak ([[02 - Pod Lifecycle, Probes and Termination]]).
- **Prefer custom metrics to external metrics** where both are possible, because the external metrics API can give access to any metric and is harder to secure (walkthrough page).
- **Do not let an HPA and a VPA act on the same resource metric** (VPA known limitations).
- **Use explicit VPA modes,** not `Auto`.
- **Start with at least 1 replica** when `minReplicas` is 0.

### Rule of thumb

Every bullet in this group is a **Rule of thumb**: my advice, with a test where one exists.

- **Choose the metric nearest to the limit of the program.** CPU for computing, queue length per worker for consumers, requests in progress for services that wait on others. Test: double the load and check that the metric per pod doubles, then double the pods and check that it halves.
- **Avoid memory as an HPA metric for most programs.** Many runtimes do not return memory when load falls, so the HPA scales up and never down. Test: remove the load and watch the working set for an hour.
- **Derive the target from the time you need.** If load can grow by 40% before a new pod is ready, a pod must have 40% to spare: a target of at most 1 / 1.4 = 71%. Test with a load ramp.
- **Set `minReplicas` for the failure of a zone or node,** not for the quietest hour. The HPA needs time that a failure does not give. At least 2, and enough to carry the load without one zone.
- **Set `maxReplicas` by what stands behind the pods.** 30 pods with 20 database connections each are 600 connections. Alert when the HPA reaches its maximum.
- **Slow down only the way down.** Leave scale-up fast. Use a scale-up window only for a noisy metric.
- **Run a new VPA in `Off` for one to two weeks.** Compare the recommendation with your values, then set `minAllowed` and `maxAllowed`, then switch the mode on.
- **Set `maxAllowed` below the size of your largest node,** or the pod can become unschedulable (the effect is in the VPA known limitations).
- **Give the HPA more than one kind of metric** if one comes from an external system, so that CPU can still scale up when the other fails.

### How fast can it be?

Add up the chain before you promise a reaction time. With default values: up to 15 s until metrics-server collects again, up to 15 s until the next pass, then scheduling, image pull, start and readiness of the pod. If a node is missing, add its start. The HPA is for load that grows over minutes. For a peak within seconds you need spare capacity: a lower target or a higher minimum. (My summary.)

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `TARGETS` shows `cpu: <unknown>/60%` | No metrics API, or a container without a CPU request | Check the `APIService` and the requests. The condition `ScalingActive` names the reason |
| `missing request for cpu in container ... of Pod ...` | One selected pod has a container without a request. It can be a pod of another workload with the same labels | Set the request, or make the labels unique |
| Reason `AmbiguousSelector` | Two HPAs select the same pods | One HPA for each workload. Do not add one beside a ScaledObject |
| High utilization, no scale-up | Starting or missing pods, tolerance, or the maximum | Example 3. Read `ScalingLimited` and the readiness of the pods |
| Always at `maxReplicas` | Pods of another workload in the average, `Value` used for a total, HPA and VPA on the same metric, or a metric that does not fall with more pods | Compare the metric for each pod. Correct the target type |
| The count jumps up and down | Metric with peaks shorter than the window, or start-up CPU | Longer scale-down window, startup probe, larger scale-down tolerance |
| The count is reset at each deployment | `spec.replicas` in the manifest | Hand the field over |
| Never scales down | One peak in every window, a failing metric, or `selectPolicy: Disabled` | Read the reasons `ScaleDownStabilized` and `FailedGet...Metric` |
| Stays at 0 with `minReplicas: 0` | A person set 0, or the Deployment was created with 0 | Set the target to 1 once |
| No scaling during a rollout | A container was renamed or added while a `ContainerResource` metric names it | Wait for the rollout, or raise `minReplicas` before it |
| New pods stay `Pending` | No room on the nodes | Node autoscaling, quotas ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]) |
| VPA recommends, pods do not change | Mode `Off` or `Initial`, one replica, values within the range, or a PodDisruptionBudget | Check in this order |
| VPA evicts, the new pods have the old values | The webhook does not work. Its failure policy is `Ignore` by default, so pods start without it | Check the webhook, its Service and certificates. The Lease check stops the updater only if the component itself is down |
| VPA makes a tiny pod large | The floor of 25m and 250Mi per pod | Lower the recommender's flags |
| ScaledObject `Ready` is `False`, reason `TriggerError` | KEDA cannot query the source | Address, credentials, network policy from the operator's namespace |
| Messages wait, zero replicas | `activationValue` too high, or the ScaledObject is paused | Lower the threshold, remove the annotation |
| After installing a second adapter, all external metrics fail | Both want `external.metrics.k8s.io` | Keep one provider |

## Debugging

### The HPA in four questions

**1. What does the controller say?** Start with the conditions and events. They hold the last decision in words.

```bash
kubectl get hpa web -n shop
kubectl describe hpa web -n shop
```

| Condition | Reason | Meaning |
|---|---|---|
| `AbleToScale` | `SucceededGetScale`, `ReadyForNewScale`, `SucceededRescale` | Good |
| | `ScaleDownStabilized`, `ScaleUpStabilized` | A window holds the count |
| | `FailedGetScale`, `FailedUpdateScale` | Target missing or not scalable, or the write failed |
| `ScalingActive` | `ValidMetricFound` | At least one metric could be used |
| | `FailedGetResourceMetric`, `FailedGetContainerResourceMetric`, `FailedGetPodsMetric`, `FailedGetObjectMetric`, `FailedGetExternalMetric` | This metric type failed. The message has the cause |
| | `ScalingDisabled` | Target at 0, not set by the HPA |
| | `InvalidSelector`, `AmbiguousSelector` | See the failure table |
| `ScalingLimited` | `DesiredWithinRange` | No limit was active |
| | `TooFewReplicas`, `TooManyReplicas` | Minimum or maximum |
| | `ScaleUpLimit`, `ScaleDownLimit` | A rate policy |
| `ScaledToZero` | `ScaledToZero`, `NotScaledToZero` | Who owns the 0 |

**2. Does the metric arrive?** Ask the same API as the controller.

```bash
kubectl get apiservice v1beta1.metrics.k8s.io v1beta1.external.metrics.k8s.io
kubectl get --raw "/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods?labelSelector=app%3Dweb"
kubectl get --raw "/apis/external.metrics.k8s.io/v1beta1/namespaces/shop/queue_messages_ready?labelSelector=queue%3Dorders"
```

**3. Which pods are counted?** Use the selector of the `scale` subresource, not the labels that you expect.

```bash
kubectl get deployment web -n shop --subresource scale -o yaml
kubectl get pods -n shop -l app=web -o wide
```

**4. Calculate it yourself.** Put the values into the steps of this file. If your result differs, look at starting pods, missing metrics and earlier proposals within the window.

The controller's metrics are useful for all HPAs together: `horizontal_pod_autoscaler_controller_reconciliations_total` and `..._metric_computation_total` with the labels `action` and `error`, and `..._reconciliation_duration_seconds` for a slow metrics API. All three are beta. `..._desired_replicas` is alpha.

### The VPA

```bash
kubectl describe vpa web -n shop
kubectl get pod <pod> -n shop -o yaml
kubectl get mutatingwebhookconfiguration vpa-webhook-config
```

Work along the chain. Is there a recommendation (`RecommendationProvided`)? Is the current request outside `lowerBound` and `upperBound`? Is there an event `EvictedByVPA` or `InPlaceResizedByVPA` on the pod? Does the new pod have the annotation `vpaUpdates`, which the admission controller writes?

### KEDA

```bash
kubectl get scaledobject order-worker -n shop
kubectl describe hpa keda-hpa-order-worker -n shop
kubectl get scaledobject order-worker -n shop -o jsonpath={.status.externalMetricNames}
```

First decide which half is responsible. At 0 replicas, look at the operator: the condition `Active`, the events and its logs. From 1 replica on, look at the HPA as above. The condition `HPAActive` on the ScaledObject repeats the state of the HPA.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Missing metrics in a scale-down | Pods without metrics count as "100% of the desired value" (Horizontal Pod Autoscaling) | For `Utilization`: 100% of the *request*, or the target if it is above 100% (`replica_calculator.go`, `GetResourceReplicas`). For raw values: the target, as documented | Scale-down is more careful. In example 4 with a request of 500m and a target of 60%, the docs' rule gives 6 pods, v1.38.0 gives 8 |
| Container missing in some pods | Those pods are ignored and the recommendation is recalculated. Listing the old and new name keeps scaling available (same page) | For `Utilization`, one pod without the container makes the whole metric fail with `container ... not found in Pod ...` (`calculatePodRequestsFromContainers`) | Scaling can stop during a rename rollout. Raise `minReplicas` before it |
| Default scale-up limit | 4 pods or 100% may be *added* in 15 s: the larger of 2n and n + 4 (same page) | True as soon as `behavior` is set. Without it: the larger of 2n and 4 in each pass (`calculateScaleUpLimit`) | Differs for 1 to 3 pods. From 3 pods: 6 instead of 7. Set `behavior: {scaleUp: {selectPolicy: Max}}` to get the documented rule |
| Waking a target that was set to 0 by hand | Change the target's count *or* the HPA's minimum (same page) | Changing the minimum does not help. Without `ScaledToZero=True`, the HPA stays off while the count is 0 (`shouldComputeMetricsForZeroReplicas`) | Set the target to at least 1 |
| Pod count for Object and External metrics | The number of Running and Ready pods (same page) | Only for `Value`. For `AverageValue`, `status.replicas` of the target (`GetExternalPerPodMetricReplicas`) | With `AverageValue`, unready and surge pods count in the tolerance check and in the displayed average |
| Queue example with `Value` | "one replica requested for each 30 queued tasks" (blog, HPA scale to zero in v1.37) | True only from 0 replicas. After that, the ratio is multiplied by the ready pods | Use `AverageValue`, as the walkthrough page does |
| In-place support in the VPA | "VPA does not support resizing pods in-place" (Autoscaling Workloads). The Vertical Pod Autoscaling page describes two in-place modes | VPA 1.8.1 has `InPlaceOrRecreate` as GA. Its own known-limitations page is outdated as well and says that pods are always recreated | Follow the Vertical Pod Autoscaling page |
| What a VPA changes | It "instructs the workload resource" to adjust requests (Vertical Pod Autoscaling, introduction) | Only pods: at creation by the webhook, later through eviction or `pods/resize` | The Deployment's template never shows the VPA's values |
| Gate for in-place resize | Enable `InPlacePodVerticalScaling` (Vertical Pod Autoscaling, VPA docs) | The gate no longer exists in v1.38.0. The feature is always on | Do not set it |
| KEDA: `tolerance` | Shown inside a policy, and as beta in Kubernetes v1.34 (ScaledObject specification 2.21) | The field belongs to `scaleUp` or `scaleDown`, beside `policies`. Beta since v1.35, stable since v1.37 | Put it one level higher |
| KEDA: skipping the check for an existing HPA | `validations.keda.sh/hpa-ownership: "true"` on the ScaledObject (KEDA 2.21 docs) | The webhook looks for the value `"false"` on the *HPA* (`scaledobject_webhook.go`) | Prefer the documented ownership transfer |

## Checklist

- [ ] The metrics API answers for the namespace (`metrics.k8s.io/v1beta1`, or the custom or external one).
- [ ] Every container, sidecars included, has a request for the resource that is used with `Utilization`.
- [ ] No other workload in the namespace shares the target's labels.
- [ ] `AverageValue` is used for totals, `Value` only for levels that fall when pods are added.
- [ ] `spec.replicas` is not in the manifest of the target.
- [ ] `minReplicas` survives the loss of a node or zone. `maxReplicas` is safe for databases and quotas.
- [ ] Start-up CPU is kept out by a startup or readiness probe.
- [ ] The program ends cleanly on SIGTERM, because every scale-down stops pods.
- [ ] There is an alert for "at the maximum" and for `ScalingActive=False`.
- [ ] HPA and VPA do not share a resource metric.
- [ ] The VPA has `maxAllowed`, an explicit mode, and at least 2 replicas to work with.
- [ ] KEDA has a `fallback`, and `activationValue` fits `value`.
- [ ] Only one provider serves `external.metrics.k8s.io`.

## Try it yourself

These need a throwaway cluster that you can afford to break, with metrics-server installed.

1. **Predict, then check.** Create a Deployment with an HPA on CPU and produce a steady load. Read the pod metrics and calculate the replica count before the HPA changes it. Observe at which step your prediction and the result differ.
2. **See the window.** Produce one short peak and stop the load. Note the time of the last high value and the time of the first scale-down. Change `stabilizationWindowSeconds` and repeat.
3. **Break a metric.** Give an HPA two metrics, one of which does not exist. Observe what happens under high load and under no load, and read the conditions in both cases.
4. **Compare advice with reality.** Run a VPA in mode `Off` beside a workload whose requests you guessed. Observe how `lowerBound` and `upperBound` move during the first day.

## Sources

Kubernetes documentation (kubernetes.io, state of 2026-12-27):

- Horizontal Pod Autoscaling: `/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`
- HorizontalPodAutoscaler Walkthrough: `/docs/tasks/run-application/horizontal-pod-autoscale-walkthrough/`
- Vertical Pod Autoscaling: `/docs/concepts/workloads/autoscaling/vertical-pod-autoscale/`
- Autoscaling Workloads: `/docs/concepts/workloads/autoscaling/`
- Resource metrics pipeline: `/docs/tasks/debug/debug-cluster/resource-metrics-pipeline/`
- Kubernetes blog, 2026: the v1.37 articles on HPA scale to zero (beta) and on the Metrics API (GA)

Kubernetes enhancement proposals (the GitHub repository `kubernetes/enhancements`, `keps/sig-autoscaling`):

- KEP-853: Configurable scale up/down velocity for HPA
- KEP-1610: Container Resource based Autoscaling
- KEP-2021: HPA supports scaling to/from zero pods for object/external metrics
- KEP-4951: Configurable tolerance for HPA
- KEP-5325: Improve pod selection accuracy across workload types
- KEP-5679: Fallback for HPA on failure to retrieve metrics
- KEP-6003: Configurable sync period for HPA

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/podautoscaler/horizontal.go`, `replica_calculator.go`, `rate_limiters.go`, `metrics/client.go`, `metrics/utilization.go`, `monitor/metrics.go`
- `pkg/controller/podautoscaler/config/v1alpha1/defaults.go`, `cmd/kube-controller-manager/app/options/hpacontroller.go`, `cmd/kube-controller-manager/app/controllermanager.go`
- `staging/src/k8s.io/api/autoscaling/v2/types.go`, `pkg/apis/autoscaling/v2/defaults.go`, `pkg/apis/autoscaling/validation/validation.go`
- `pkg/registry/autoscaling/horizontalpodautoscaler/strategy.go`, `pkg/registry/apps/deployment/storage/storage.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/controller_policy.go`, `pkg/features/kube_features.go`, `CHANGELOG/CHANGELOG-1.37.md`

Vertical Pod Autoscaler, the GitHub repository `kubernetes/autoscaler` at tag vertical-pod-autoscaler/v1.8.1, `vertical-pod-autoscaler/`:

- `docs/installation.md`, `docs/features.md`, `docs/components.md`, `docs/known-limitations.md`, `docs/faq.md`, `docs/sidecar-containers.md`
- `deploy/vpa-v1-crd-gen.yaml`, `pkg/apis/autoscaling.k8s.io/v1/types.go`
- `pkg/recommender/logic/`, `pkg/recommender/model/`, `pkg/recommender/config/config.go`
- `pkg/updater/logic/updater.go`, `pkg/updater/priority/`, `pkg/updater/restriction/`, `pkg/updater/config/config.go`
- `pkg/admission-controller/config.go`, `pkg/admission-controller/resource/pod/`

KEDA, the GitHub repository `kedacore/keda` at tag v2.21.2, and its documentation for 2.21 (repository `kedacore/keda-docs`, state of 2026-12-26):

- `apis/keda/v1alpha1/`, `config/crd/bases/`, `controllers/keda/hpa.go`, `controllers/keda/scaledobject_controller.go`
- `pkg/scaling/executor/scale_scaledobjects.go`, `pkg/scaling/executor/scale_jobs.go`, `pkg/fallback/fallback.go`, `pkg/scalers/rabbitmq_scaler.go`
- Docs: KEDA Concepts, Scaling Deployments, Scaling Jobs, ScaledObject and ScaledJob specification, Admission Webhooks, Cluster, KEDA Metrics Server, RabbitMQ Queue and CPU scalers

metrics-server: the README of the GitHub repository `kubernetes-sigs/metrics-server`, read 2026-12-28.

## Self-check questions

1. Six ready pods request 200m CPU each and use 150m on average. The target is 50%. How many replicas does the HPA propose?
2. An HPA shows 90% / 60% with 10 replicas and does not scale up. Name three explanations that are not faults.
3. A queue holds 100 messages, a worker should handle 25, and 5 workers run. What do `AverageValue: 25` and `Value: 25` propose?
4. An HPA has a CPU metric and an external metric. The external system is down. What happens when CPU is high, and what when CPU is low?
5. You set a Deployment to 0 to pause it. The HPA has `minReplicas: 0`. Does it come back by itself when messages arrive?
6. Why does the VPA multiply the upper bound by a factor that shrinks with time?
7. A VPA in `InPlaceOrRecreate` meets a node without free memory. What happens in the next ten minutes?
8. A KEDA ScaledObject is at 0 and its HPA reports `ScalingActive=False`. Is this a problem?

> [!success]- Answers
> 1. Utilization is 150 / 200 = 75%. The ratio is 75 / 50 = 1.5, outside the tolerance. The proposal is 1.5 x 6 = 9.
> 2. Pods that are still starting or have no metrics, which count as 0 in the second calculation and can bring the ratio into tolerance or below 1. The maximum is reached (`TooManyReplicas`). A rate policy, a scale-up window or `selectPolicy: Disabled` holds the count.
> 3. `AverageValue`: 100 / (5 x 25) = 0.8, outside the tolerance, so ceil(100 / 25) = 4. `Value`: 100 / 25 = 4, times 5 ready pods = 20. Only the first is sensible for a queue.
> 4. High CPU: it scales up, because one valid metric is enough for that direction. Low CPU: no change, because the failed metric might need the pods.
> 5. No. `ScaledToZero` is not `True`, so the HPA treats the 0 as a pause. Set the Deployment to at least 1. One caution: if the HPA itself had scaled to 0 before, the condition can be `True`, and then it does come back.
> 6. A short history may not contain the busy hours. The large factor makes the range wide, so that the updater does not shrink pods on weak evidence.
> 7. The kubelet defers the resize. The updater waits for 5 minutes. After that it evicts the pod, if the replica checks and the PodDisruptionBudget allow it, and the replacement gets the new values from the webhook on a node that has room.
> 8. Not if the reason is `ScalingDisabled`. At zero, KEDA is responsible, and the HPA is meant to stand aside. A reason such as `FailedGetExternalMetric` is a problem.

**Next:** [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]
