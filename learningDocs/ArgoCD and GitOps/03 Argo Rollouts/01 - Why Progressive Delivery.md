#argocd #rollouts #progressive-delivery

# Why progressive delivery

> [!abstract] What you will learn
> - What a Kubernetes Deployment's rolling update protects you from, and the failures it lets through to every user.
> - What progressive delivery is: limiting exposure, observing, and deciding automatically whether to continue or roll back.
> - The deployment strategies (recreate, rolling update, blue-green, canary) and related techniques (header routing, mirroring, experiments, feature flags), and what each costs.
> - What an application must tolerate before any of these strategies is safe: two versions running at once.
> - Where progressive delivery sits in a GitOps setup, and why an Argo Rollouts rollback does not touch Git.
> - What Argo Rollouts is and is not, as a map for the rest of this module.

## The problem

Asha ships version 2 of `guestbook`, a Deployment with ten replicas managed by Argo CD. The image passes CI. The new pods start, the readiness probe on `/healthz` returns 200, and the rolling update replaces all ten pods in under two minutes. Argo CD reports the Application `Synced` and `Healthy`.

Version 2 has a bug in the code path that saves a new entry. Every save returns 500. The readiness probe never calls that path, so Kubernetes considers every new pod ready, and the rollout completes exactly as designed. Within two minutes all users hit the bug. Ravi sees the error-rate alert ten minutes later, reverts the commit, and waits for Argo CD to sync the old image back. The outage lasts about fifteen minutes and affects everyone.

Nothing malfunctioned. The Deployment did its job: it kept enough pods ready during the update. It has no idea whether the new version is *correct*, it exposes the new version to traffic in proportion to how many pods it has replaced, and when something goes wrong it does nothing on its own. Progressive delivery exists to close those three gaps.

## What a Deployment gives you, and what it does not

A Kubernetes Deployment with the default `RollingUpdate` strategy replaces pods gradually. By default it keeps at least 75% of the desired pods up (25% max unavailable) and runs at most 125% (25% max surge), according to the Kubernetes Deployment documentation (read 2026-11-30). A pod counts toward progress once it is ready, or ready for `minReadySeconds` if you set it.

| Question | What a Deployment does |
|---|---|
| Is the new pod able to start and answer its readiness probe? | Yes, it waits for readiness before continuing |
| Is the new version returning correct results to real users? | It does not know |
| Can I send 5% of traffic to the new version with 10 pods? | No. Traffic follows the Service, which load-balances across ready pods, so the share is roughly the share of pods |
| Can I stop at 20% and wait for a human or a metric? | Only by pausing the Deployment by hand (`spec.paused`); there is no built-in step that waits |
| What happens if the rollout gets stuck? | After `progressDeadlineSeconds` (default 600) it sets a condition, and that is all |
| Who rolls back? | You do, with `kubectl rollout undo` or, under GitOps, by reverting the commit |

The last two rows are explicit in the Kubernetes documentation: "Kubernetes takes no action on a stalled Deployment other than to report a status condition with `reason: ProgressDeadlineExceeded`. Higher level orchestrators can take advantage of it and act accordingly, for example, rollback the Deployment to its previous version." Argo CD maps that condition to `Degraded` health ([[09 - Health Assessment and Lua Health Checks]]), but Argo CD does not roll anything back either. The "higher level orchestrator" the documentation describes is what this module is about.

## Progressive delivery, defined

The Argo Rollouts documentation defines it this way (`argo-rollouts` `docs/concepts.md` at v1.10.2): "Progressive delivery is the process of releasing updates of a product in a controlled and gradual manner, thereby reducing the risk of the release, typically coupling automation and metric analysis to drive the automated promotion or rollback of the update."

That definition has three ingredients. Every tool and every strategy in this module is some combination of them.

```mermaid
flowchart LR
    E["Limit exposure<br/>only some users or no users<br/>see the new version"] --> O["Observe<br/>metrics, tests, humans<br/>judge the new version"]
    O --> D{"Decide"}
    D -->|"good"| X["Increase exposure<br/>or promote fully"]
    D -->|"bad"| R["Roll back to the<br/>stable version"]
    D -->|"unsure"| P["Pause for a human"]
    X --> O
```

- **Limit exposure.** Run the new version where it can do little harm: behind a preview Service nobody uses, on a small share of traffic, or for requests that carry a test header.
- **Observe.** Measure the new version against what "good" means for this service. A service level indicator (SLI, a measured property of the service such as error rate or 99th-percentile latency) is the usual input. A readiness probe is not enough, as the Problem showed.
- **Decide.** Promote, roll back or pause, ideally without a human. The Argo Rollouts best-practices page says the end goal is "fully automated deployments that also include rollbacks when needed" and that manual promotions "are best used for experimentation and test reasons" (`docs/best-practices.md` at v1.10.2).

The value comes from the loop, not from any one ingredient. A canary with no metrics is a slower rolling update. Metrics with no ability to limit exposure tell you about the outage while it happens to everyone.

## Deployment strategies

The Argo Rollouts concepts page describes four strategies and states that "Argo Rollouts only supports Blue-Green and Canary". (Its FAQ page also lists "Rolling Update"; the `RolloutStrategy` type in `pkg/apis/rollouts/v1alpha1/types.go` has exactly two fields, `blueGreen` and `canary`, so the concepts page is the accurate one. A canary with no steps behaves much like a rolling update, which is probably what the FAQ means.)

| Strategy | How it replaces the old version | Two versions at once? | Exposure control | Cost |
|---|---|---|---|---|
| Recreate | Delete all old pods, then start new ones | No | None: downtime, then everyone | Downtime on every release |
| Rolling update | Replace pods gradually, gated on readiness | Yes, briefly | Proportional to pods replaced | No correctness gate |
| Blue-green | Run the full new version beside the old, test it, then switch all traffic at once | Yes | 0% or 100% of production traffic | Up to double the pods during the update |
| Canary | Shift a growing share of traffic to the new version in steps | Yes, for the whole update | Gradual; fine-grained with a traffic router | Longer releases, needs metrics to pay off |

```mermaid
flowchart TB
    subgraph BG["Blue-green"]
        direction LR
        U1["Users"] -->|"100%"| A1["active Service"] --> V1a["v1 pods"]
        T1["Testers, CI, analysis"] --> P1["preview Service"] --> V2a["v2 pods"]
    end
    subgraph CN["Canary"]
        direction LR
        U2["Users"] --> S2["traffic split"]
        S2 -->|"80%"| V1b["v1 pods"]
        S2 -->|"20%"| V2b["v2 pods"]
    end
```

**Blue-green** keeps production on the old version (the *active* stack) while the new version runs at full size behind a *preview* Service. You test the preview stack with smoke tests, a human or automated analysis, and then switch the active Service to it in one move. Rollback is the same move in reverse, and it is fast as long as the old pods are still running. The trade-off is that the switch is all-or-nothing: whatever the tests missed hits every user at once. [[03 - Blue-Green Deployments]] covers the Argo Rollouts implementation.

**Canary** sends a small share of production traffic to the new version and increases it in steps, pausing and analysing between them. A bug hits a fraction of users for a short time. Without a traffic router, the share is approximated by the ratio of new to old pods, so with ten replicas the smallest step is about 10%. With a traffic router (an ingress controller, a service mesh, or a Gateway API implementation, which can split requests by weight independently of pod counts), the share can be 1% with two pods. [[04 - Canary Deployments]] and [[05 - Traffic Management and Plugins]] cover both.

The concepts page summarises the trade-off in a table; three of its rows matter most when choosing:

| | Blue/Green | Basic canary | Canary with traffic manager |
|---|---|---|---|
| Works with queue workers | Yes | No | No |
| Traffic switch | All or nothing | Gradual percentage | Gradual percentage |
| Failure blast radius | Massive impact | Low impact | Low impact |

"Works with queue workers" deserves a sentence. A canary limits exposure by limiting *requests*. A worker that pulls jobs from a queue receives no requests; three canary workers out of ten simply take about 30% of the jobs, and nothing in the Service or the traffic router can change that. Blue-green works for workers in a different way: the preview stack can be started and checked before production depends on it (with care, because preview workers will also consume from the queue unless the application is told not to, for example through the ephemeral labels described in [[03 - Blue-Green Deployments]]).

### Related techniques

These are not separate strategies in Argo Rollouts, but they appear in the canary chapters and are worth naming now.

| Technique | What it does | In Argo Rollouts |
|---|---|---|
| Header-based routing | Requests with a given header (a tester, an internal user) go to the new version, everyone else to the old | `setHeaderRoute` canary step, traffic router required ([[05 - Traffic Management and Plugins]]) |
| Traffic mirroring (shadowing) | A copy of live requests goes to the new version; its responses are discarded | `setMirrorRoute` canary step, traffic router required |
| Experiments | Run baseline and candidate versions side by side for a fixed time and compare their metrics | `Experiment` resource and `experiment` step ([[07 - Experiments]]) |
| Feature flags | The new code ships dark and is switched on per user inside the application | Outside Rollouts entirely; complementary |

Feature flags deserve a note because they are often presented as an alternative. They limit exposure at the level of a feature, inside one running version, and need application code. Progressive delivery with Rollouts limits exposure at the level of a whole version and needs no code changes. Teams that do both use flags for product risk and Rollouts for deployment risk (a bad build, a broken dependency, a memory leak).

## What the application must tolerate

Blue-green and canary both run the old and new versions at the same time. The best-practices page puts it bluntly: "Before using Argo Rollouts you need to contact the developers of the application and verify that you can indeed run multiple versions of the same application at the same time." Check these before choosing a strategy:

- **Database schema.** Both versions read and write the same database. A migration that drops or renames a column breaks the old version the moment it runs. Use expand-and-contract migrations: add first, migrate readers and writers over several releases, remove last.
- **APIs between services.** Clients of `guestbook` may hit either version during a canary. Responses must be compatible both ways.
- **Shared resources and locks.** The page names "writing to a shared file" and "worker type applications (that load data from queues)" as cases that "will rarely work ok without source code modifications".
- **Sessions and caches.** A user whose requests alternate between versions (canary without stickiness) must not see broken state.
- **Infrastructure components.** The page says using Argo Rollouts for "infrastructure" applications such as cert-manager, nginx, coredns or sealed-secrets "is **NOT** recommended".

Recreate is the only strategy that avoids the first four problems, at the price of downtime.

## Progressive delivery in a GitOps setup

GitOps says Git holds the desired state and an agent makes the cluster match it ([[01 - What GitOps Is]]). Progressive delivery adds a question GitOps does not answer: *how* the cluster moves from the old desired state to the new one, and what happens when the new one turns out to be bad.

With Argo CD and Argo Rollouts, the responsibilities split cleanly:

- **Git and Argo CD** decide *what* should run: the Rollout manifest with version N+1.
- **Argo Rollouts** decides *how and whether* the transition completes: which pods get traffic, when to pause, and when to give up and send traffic back to version N.

```mermaid
sequenceDiagram
    participant G as Git
    participant CD as Argo CD
    participant R as Rollout object (live)
    participant C as Rollouts controller
    G->>CD: commit changes image to v2
    CD->>R: sync applies the new pod template
    C->>R: sees new template, starts v2 beside v1
    C->>C: analysis fails
    C->>R: abort, traffic back to v1, status Degraded
    CD->>CD: live spec still equals Git, so Synced, but health Degraded
    Note over G,C: Git still says v2. Nobody reverted anything.
```

The Rollouts FAQ is explicit that "Argo Rollouts doesn't read/write anything to Git", and that after an automatic rollback the Rollout "is marked as 'Degraded' both in ArgoCD and Argo Rollouts" while "Argo CD syncs take no further action as the Rollout object in Git is exactly the same as in the cluster" (`docs/FAQ.md` at v1.10.2). There is no loop: Argo CD compares the Rollout's spec, which still says v2, and Rollouts keeps running v1 because the update was aborted. The cluster is healthy on the old version, the Application shows `Degraded`, and the expected next step is to fix the bug and roll forward with a new commit. The FAQ also says Rollouts rollbacks and Argo CD rollbacks "are completely unrelated": the first moves traffic within the cluster, the second points an Application at an older Git revision.

This split is a feature. The decision to roll back has to be made in seconds, from live metrics, which is exactly what a controller in the cluster is good at and what a Git workflow is bad at. The record of what *should* run stays in Git. [[08 - Rollouts with Argo CD]] covers the integration in depth: health, resource actions such as promote and abort ([[10 - Resource Actions]]), and the diff behaviour of fields that the Rollouts controller writes.

## What Argo Rollouts is, and is not

Argo Rollouts is a Kubernetes controller plus a set of custom resource definitions (CRDs, schemas that add new resource kinds to the Kubernetes API). The `Rollout` resource is, in the words of the concepts page, "equivalent to a Kubernetes Deployment object" with blue-green and canary strategies added. `AnalysisTemplate`, `ClusterAnalysisTemplate` and `AnalysisRun` describe and record metric checks, and `Experiment` runs versions side by side. [[02 - Rollouts Architecture and the Rollout Resource]] describes each piece.

Its scope is deliberately narrow, and the documentation is direct about the limits:

| Scope question | Answer at v1.10.2 | Source |
|---|---|---|
| Does it need Argo CD? | No. "Argo Rollouts is a standalone project" | `docs/FAQ.md` |
| Does it need GitOps? | No. It "will react to any manifest change regardless of how the manifest was changed" | `docs/FAQ.md` |
| Does it need a service mesh? | No. Without one it splits traffic by replica counts | `docs/FAQ.md` |
| Can one controller manage Rollouts in other clusters? | No. "You need the Rollout CRD as well as the controller in the deployment cluster" | `docs/FAQ.md` |
| Does it manage multi-service releases with dependencies? | No. "Argo Rollouts knows nothing about application dependencies" | `docs/FAQ.md` |
| Does it touch plain Deployments? | No. It "will not tamper with or respond to any changes that happen on normal Deployment Resources" | `docs/architecture.md` |
| How long should an update take? | "brief deployments that take 15-20 minutes or maximum 1-2 hours" | `docs/best-practices.md` |
| Is it for preview or ephemeral environments? | No; the page points to the ApplicationSet Pull Request generator instead | `docs/best-practices.md` |
| Is the `v1alpha1` API unstable? | The FAQ says "the current API _is stable_"; "alpha" here does not carry the Kubernetes meaning | `docs/FAQ.md` |

The last row matters for the feature-maturity rule of this book: the Alpha and Beta labels come from the Argo CD feature-maturity page, which does not cover Rollouts, and the Rollouts project itself calls its `v1alpha1` API stable.

The "one stable, one new" assumption is worth absorbing early. The best-practices page says Argo Rollouts "always works with the assumption that there is one stable/previous version and one preview/next version". If version 1.3 is stable, 1.4 is being tested and someone deploys 1.5, the new state is 1.3 stable and 1.5 preview, and a rollback goes to 1.3 "regardless of how many 'hotfixes' have been previewed in-between". Long-lived parallel versions break this model; short updates keep it simple.

## Example

The same `guestbook` application three ways. First, the Deployment from the Problem: correct, but with no exposure control or correctness gate.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  progressDeadlineSeconds: 600
  selector:
    matchLabels:
      app: guestbook
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 25%
  template:
    metadata:
      labels:
        app: guestbook
    spec:
      containers:
        - name: guestbook
          image: registry.example.com/guestbook:2.0.0
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
```

Second, a blue-green Rollout. The pod template is unchanged. The strategy adds an active and a preview Service and stops before the switch until someone (or something) promotes it. The two Services it names must exist; [[03 - Blue-Green Deployments]] shows the full set of objects.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  revisionHistoryLimit: 3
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
          image: registry.example.com/guestbook:2.0.0
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
  strategy:
    blueGreen:
      activeService: guestbook-active
      previewService: guestbook-preview
      autoPromotionEnabled: false
```

Third, a basic canary Rollout (no traffic router). Traffic follows pod ratios through one Service, so with ten replicas `setWeight: 10` means one new pod. The empty `pause: {}` waits for a human; the timed pause continues on its own.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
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
          image: registry.example.com/guestbook:2.0.0
          ports:
            - containerPort: 8080
  strategy:
    canary:
      steps:
        - setWeight: 10
        - pause: {}
        - setWeight: 50
        - pause:
            duration: 10m
```

None of these Rollouts has an automated gate yet. A human promotes the blue-green one and the first canary pause. That is a useful first stage, and the best-practices page says to get metrics in place and "test them with dry-runs before applying them to production deployments". Adding analysis is [[06 - Analysis and Metric Providers]].

> [!info] Built from
> The Deployment fields and defaults come from the Kubernetes Deployment documentation (read 2026-11-30). The Rollouts are built from `docs/features/bluegreen.md`, `docs/features/specification.md` and the `RolloutSpec`, `BlueGreenStrategy` and `CanaryStrategy` types in `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2, and are validated against the v1.10.2 Rollout CRD.

## Under the hood

This chapter is conceptual, so this walkthrough stays at the level of "where each ingredient lives". [[02 - Rollouts Architecture and the Rollout Resource]] traces the reconcile loop in full.

**1. The Deployment controller only reports.** As quoted above, Kubernetes sets `Progressing=False` with reason `ProgressDeadlineExceeded` and keeps retrying. It never reverts the template. Rollouts copies the idea: its `progressDeadlineSeconds` also defaults to 600 (`DefaultProgressDeadlineSeconds` in `utils/defaults/defaults.go`), and by default it also only reports (`calculateRolloutConditions` in `rollout/sync.go` sets the same reason, `ProgressDeadlineExceeded`, through `conditions.TimedOutReason`). It goes further only if you set `spec.progressDeadlineAbort: true`, in which case `evaluateProgressDeadlineAbort` in `rollout/sync.go` aborts the update.

**2. One controller, two strategies.** Every reconcile of a Rollout ends in `reconcile()` in `rollout/context.go`, which handles pause conditions and pure scaling events and then dispatches on the strategy:

```go
if c.rollout.Spec.Strategy.BlueGreen != nil {
    return c.rolloutBlueGreen()
}

// Due to the rollout validation before this, when we get here strategy is canary
return c.rolloutCanary()
```

`ValidateRolloutStrategy` in `pkg/apis/rollouts/validation/validation.go` guarantees exactly one is set: none gives "Rollout has missing field '.spec.strategy.canary or .spec.strategy.blueGreen'", both gives "Multiple Strategies can not be listed".

**3. Limiting exposure.** Two mechanisms, used by both strategies:
- *Replica counts.* `NewRSNewReplicas` in `utils/replicaset/replicaset.go` computes how big the new ReplicaSet should be: the full count (or `previewReplicaCount`) for blue-green, and a weight-derived count for canary.
- *Service selectors.* `switchServiceSelector` in `rollout/service.go` patches a Service's selector with the label `rollouts-pod-template-hash` set to one ReplicaSet's hash, so the Service sends traffic only to that ReplicaSet's pods. Blue-green moves the active and preview Services this way; canary uses it for its stable and canary Services. Traffic routers add weight-based splitting on top (`rollout/trafficrouting.go`).

**4. Observing.** `reconcileAnalysisRuns` in `rollout/analysis.go` creates and tracks `AnalysisRun` objects for the current update: pre- and post-promotion runs for blue-green, step and background runs for canary. The analysis controller (`analysis/`) takes the measurements.

**5. Deciding.** The rollout keeps its decisions in a small `pauseContext` (`rollout/pause.go`) during each reconcile: `AddPauseCondition` for "wait", `AddAbort` for "give up". A failed or errored AnalysisRun becomes an abort, an inconclusive one becomes a pause (for blue-green, `setPauseOrAbortForBlueGreen` in `rollout/analysis.go`). Promotion is `shouldFullPromote` and `promoteStable` in `rollout/sync.go`: when the new ReplicaSet is judged good, its hash is written to `status.stableRS`. Rollback is the reverse: on abort the controller sends traffic back to the ReplicaSet named in `status.stableRS`. Nothing in that path writes to the Rollout's spec, which is why Git and Argo CD see no change.

**6. The first deploy skips the strategy.** `shouldFullPromote` returns "Initial deploy" when there is no stable ReplicaSet yet, so a brand-new Rollout is scaled up and marked stable at once. The FAQ describes the same: "As with Deployments, Rollouts does not follow the strategy parameters on the initial deploy." Steps, pauses and analysis start with the second version.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Bad version reaches every user even though pods are "ready" | Readiness probe checks liveness of the process, not correctness; no gate between readiness and full exposure | Limit exposure (blue-green preview or canary) and gate on SLIs, not on readiness |
| After switching to a Rollout, the first release did not pause or run analysis | Initial deploys skip the strategy (`shouldFullPromote` returns "Initial deploy") | Expected. The strategy applies from the second pod template onwards |
| Canary of a queue worker gives no protection | Canary limits requests; workers pull jobs, so exposure equals the pod share | Use blue-green, or make the application aware of its role through ephemeral labels |
| Old version breaks during a canary or blue-green update | Breaking schema migration or incompatible API change; two versions run at once | Expand-and-contract migrations; backward- and forward-compatible APIs |
| Application shows `Degraded` in Argo CD although users see no problem | Rollouts aborted and returned traffic to the stable version; Git still holds the bad version | Fix forward with a new commit, or revert in Git; the cluster is already safe |
| Releases sit half-promoted for days, rollbacks go to an unexpected version | Long-running previews violate the "one stable, one new" model | Keep updates short (the docs suggest 15-20 minutes, at most 1-2 hours) |
| Team promotes by hand and gains little | No metrics to automate the decision | Build SLI-based analysis, dry-run it, then make it gate promotion |

## Debugging

At this stage the questions are "did the old process catch it?" and "would a strategy have helped?".

- **Did the Deployment report a stall?** `kubectl -n guestbook get deployment guestbook -o jsonpath='{.status.conditions[?(@.type=="Progressing")]}'` shows reason `ProgressDeadlineExceeded` when the deadline passed. Argo CD shows this resource as `Degraded`.
- **What does the Rollout think?** `kubectl argo rollouts get rollout guestbook -n guestbook` prints the status, strategy, revisions and the ReplicaSet and pod tree; `-w` watches it. `kubectl argo rollouts status guestbook -n guestbook --timeout 10m` waits until the Rollout is `Healthy` or `Degraded` and returns an error for `Degraded` or a timeout (`pkg/kubectl-argo-rollouts/cmd/status/status.go`).
- **Why did it stop?** `status.phase` and `status.message` on the Rollout carry the controller's own summary (`CalculateRolloutPhase` in `utils/rollout/rolloututil.go`), for example `Paused` with `BlueGreenPause`, or `Degraded` with `RolloutAborted: ...`. Argo CD's Rollout health check passes the phase through, mapping `Paused` to `Suspended` (`resource_customizations/argoproj.io/Rollout/health.lua` in `argo-cd` at v3.6.3).
- **Events.** `kubectl -n guestbook get events --field-selector involvedObject.kind=Rollout` lists `SwitchService`, `RolloutPaused`, `RolloutAborted`, `RolloutCompleted` and `ScalingReplicaSet` events, emitted from `rollout/service.go` and `rollout/sync.go`.

## When to use progressive delivery

| Situation | Choose | Why |
|---|---|---|
| Stateless HTTP service, good SLIs, frequent releases | Canary with analysis | Smallest blast radius, automated rollback |
| Service that cannot run two versions behind one Service, or needs full-size testing before any user sees it | Blue-green | Only one version takes production traffic; full-size preview |
| Queue workers or batch consumers | Blue-green, or a Deployment | Canary cannot limit exposure without requests |
| No metrics yet | Blue-green or canary with manual pauses, while you build metrics | Still limits exposure; promote by hand |
| Application cannot tolerate two versions at all | Deployment with `Recreate` | Accept downtime rather than corruption |
| Infrastructure add-ons (cert-manager, CoreDNS, ingress controllers) | Plain Deployment or DaemonSet | Explicitly not recommended for Rollouts |
| Ordering releases across many clusters or Applications | ApplicationSet progressive syncs ([[07 - Progressive Syncs]]) | Rollouts works within one cluster and one application |
| Short-lived preview environment per pull request | ApplicationSet Pull Request generator ([[03 - SCM Provider, Pull Request and Other Generators]]) | Rollouts is for releasing, not for environments |

## Sources

- `argo-rollouts` `docs/concepts.md` at v1.10.2 (definitions, strategies, comparison table)
- `argo-rollouts` `docs/architecture.md` at v1.10.2
- `argo-rollouts` `docs/FAQ.md` at v1.10.2 (scope, GitOps interaction, rollbacks)
- `argo-rollouts` `docs/best-practices.md` at v1.10.2 (compatibility, duration, metrics, one stable and one new version)
- `argo-rollouts` `docs/features/bluegreen.md` and `docs/features/specification.md` at v1.10.2
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2: `RolloutStrategy`, `BlueGreenStrategy`, `CanaryStrategy`
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` at v1.10.2: `ValidateRolloutStrategy`
- `argo-rollouts` `rollout/context.go` at v1.10.2: `reconcile`
- `argo-rollouts` `rollout/sync.go` at v1.10.2: `calculateRolloutConditions`, `evaluateProgressDeadlineAbort`, `shouldFullPromote`, `promoteStable`
- `argo-rollouts` `rollout/service.go`, `rollout/analysis.go`, `rollout/pause.go` at v1.10.2: `switchServiceSelector`, `reconcileAnalysisRuns`, `setPauseOrAbortForBlueGreen`, `pauseContext`
- `argo-rollouts` `utils/replicaset/replicaset.go` and `utils/defaults/defaults.go` at v1.10.2: `NewRSNewReplicas`, `DefaultProgressDeadlineSeconds`
- `argo-rollouts` `utils/rollout/rolloututil.go` and `pkg/kubectl-argo-rollouts/cmd/status/status.go` at v1.10.2
- `argo-cd` `resource_customizations/argoproj.io/Rollout/health.lua` at v3.6.3
- Kubernetes documentation, Deployments: https://kubernetes.io/docs/concepts/workloads/controllers/deployment/ (read 2026-11-30)

## Key takeaways

- A rolling update gates on readiness, exposes the new version in proportion to pods replaced, and never rolls back on its own. `ProgressDeadlineExceeded` is a report, not an action.
- Progressive delivery is a loop: limit exposure, observe with real SLIs, decide automatically. The loop is the value.
- Blue-green switches all traffic at once after testing a full-size preview; canary shifts traffic in steps. Canary has the smaller blast radius but needs requests to control, and fine-grained steps need a traffic router.
- Both strategies run two versions at once. Schema, API, queue and shared-resource compatibility come first.
- In GitOps, Git says what should run and Rollouts decides whether the transition completes. A Rollouts rollback changes traffic, not Git; Argo CD shows `Synced` and `Degraded` until you fix forward.
- Argo Rollouts is one controller per cluster, for one application at a time, with no dependency on Argo CD or Git. Updates should be short.

## Common misconceptions

- **"Readiness probes make rolling updates safe."** They make them available, not correct. A ready pod can return errors on every real request.
- **"Kubernetes rolls back a failed Deployment."** It reports `ProgressDeadlineExceeded` and keeps retrying. Rolling back is someone else's job.
- **"A canary without metrics is still a safety net."** It is a slower rolling update with manual pauses. Without a signal to act on, nobody rolls back until users complain.
- **"Argo Rollouts rolls back by reverting Git."** It never touches Git. It moves traffic back to the stable ReplicaSet and reports `Degraded`.
- **"Blue-green is always safer than canary."** Blue-green protects users until the switch, then exposes all of them at once. Canary exposes a few early but limits the damage.
- **"`v1alpha1` means the Rollouts API is experimental."** The project states the API is stable; the version name follows the project's own convention.
- **"Progressive delivery replaces staging."** It catches what only production traffic reveals. It does not replace the tests that should catch the rest before production.

## Self-check questions

1. Name three things a Deployment's rolling update does not do that progressive delivery requires.
2. What exactly does Kubernetes do when a Deployment exceeds `progressDeadlineSeconds`, and what does Argo CD show?
3. Why does a canary give little protection to a queue worker, and what does blue-green offer instead?
4. With ten replicas and no traffic router, what is the smallest traffic share a canary can give the new version, and why?
5. A Rollout aborts after Argo CD synced version 2. What does Git contain, what runs in the cluster, and what are the Application's sync and health statuses?
6. Production runs a Deployment at version 2. You delete it and apply a new Rollout with canary steps whose pod template is version 3. Version 3 goes straight to 100% with no pause. Why?
7. Give two reasons the Rollouts documentation recommends short updates.

> [!success]- Answers
> 1. Any three of: check correctness beyond readiness; control traffic share independently of pod count; pause at a step until a metric or human decides; roll back automatically on failure.
> 2. It sets the `Progressing` condition to `False` with reason `ProgressDeadlineExceeded` and keeps retrying; it takes no other action. Argo CD's Deployment health check maps that condition to `Degraded`.
> 3. Canary limits exposure by limiting requests. Workers pull jobs from a queue, so a canary worker takes a share of jobs equal to its share of pods, and nothing can lower that. Blue-green runs the new stack fully before production depends on it, so it can be checked first (the application must avoid consuming production work from the preview stack, for example by reading an ephemeral label).
> 4. About 10%, one pod in ten. Without a traffic router the Service load-balances across ready pods, so the share follows the pod ratio.
> 5. Git contains version 2. The cluster runs version 1, because the abort sent traffic back to the stable ReplicaSet. The Application is `Synced` (the live Rollout spec still equals Git) and `Degraded` (the Rollout's phase after an abort).
> 6. The new Rollout has no stable ReplicaSet (`status.stableRS` is empty), so `shouldFullPromote` returns "Initial deploy" and the controller scales version 3 up and marks it stable at once. Steps apply only from the Rollout's second pod template. Migrating with `workloadRef`, so the Rollout starts from the running version, avoids this ([[10 - Migrating Deployments to Rollouts]]).
> 7. The model assumes one stable and one new version; long previews lead to ambiguous states when a third version arrives, and rollbacks go to the stable version regardless of intermediate previews. Long updates also mean a human is watching instead of metrics deciding.

## Exercises

1. Read the "Failed Deployment" and "Progress Deadline Seconds" sections of the Kubernetes Deployment documentation. List every condition reason a Deployment can report during an update and decide, for each, whether a progressive delivery controller should pause, abort or ignore it.
2. Take a service you run. Write down its two most important SLIs, the threshold that should block a release, and how long after a release you would need to observe them to be confident. Compare with the "5-15 minutes" the best-practices page asks for.
3. For the same service, go through the compatibility list in this chapter (schema, APIs, shared resources, sessions, queues). Decide which strategy it can use today and what would have to change for a canary.
4. Read `reconcile()` in `rollout/context.go` and `shouldFullPromote` in `rollout/sync.go` at v1.10.2. Write one sentence for each branch of `shouldFullPromote` for blue-green, explaining when it returns a reason and when it returns the empty string.
5. Design the release flow for a team that has no metrics yet: which strategy, where the human pauses go, and which metric you would add first to remove one of those pauses.

## What changed in your mental model?

Before: deploying safely means a rolling update with good probes, and rollback means reverting Git. After: probes only prove a pod can serve, and a rolling update hands the new version to everyone as fast as pods become ready. Progressive delivery adds a controlled, observed transition with an automatic decision at the end. In GitOps, the transition and its rollback happen in the cluster, quickly, while Git keeps describing the intended version, and the two meet again when you roll forward.

## Can you explain this to a teammate?

A teammate says: "We already have Argo CD with self-heal and good readiness probes, and we can revert a commit in a minute. Why add Argo Rollouts?" Explain in two minutes, using the `guestbook` outage from this chapter, what each of those protects against and what it does not, and what a Rollout with analysis would have changed about the fifteen-minute outage.

## Red-team this design

> The platform team mandates Argo Rollouts for every workload in the cluster, including the ingress controller, CoreDNS and the order-processing queue workers, all with the same canary: `setWeight: 20`, `pause: {}`, `setWeight: 100`. There is no analysis; the on-call engineer promotes after "looking at Grafana". The order service runs a database migration in an init container that renames a column. Updates usually sit at the first pause overnight. When an update looks bad, the runbook says to run `git revert` and wait for Argo CD.

What can go wrong?

> [!success]- Discussion
> - **Infrastructure components:** the documentation explicitly recommends against Rollouts for ingress controllers and CoreDNS. A bad step there breaks every application, and these components often cannot run two versions behind the same entry point safely.
> - **Queue workers on canary:** 20% of workers is 20% of orders processed by the new version, regardless of the weight's intent. There is no exposure control.
> - **Breaking migration:** renaming a column breaks the old version, which still serves 80% of traffic during the pause. Use expand-and-contract.
> - **Manual promotion by eye:** no automated gate means no automatic rollback; the overnight pause also leaves two versions running for hours, against the short-update guidance, and with no one watching.
> - **`git revert` as the rollback path:** slower than an abort, which sends traffic back to the stable ReplicaSet at once. The revert is still useful afterwards to make Git match the intended version, but it should not be the emergency action.
> - **One template for everything:** different services have different risks and signals. The strategy belongs to each service.

## Common interview and system-design question

*"How would you reduce the blast radius of bad releases for a set of Kubernetes services deployed with GitOps?"* A strong answer starts with the gap: readiness gates availability, not correctness, and Kubernetes never rolls back on its own. It then introduces progressive delivery as limit exposure, observe, decide. It picks strategies per service (canary with a traffic router for HTTP services with good SLIs, blue-green for services that need full-size testing or cannot split requests, plain Deployments for infrastructure), names the compatibility prerequisites (expand-and-contract migrations, compatible APIs), and defines automated analysis on SLIs with dry-runs before enforcement. It explains the GitOps split: Git and Argo CD own the desired version, Argo Rollouts owns the transition and rolls back traffic without touching Git, and the team rolls forward. Strong candidates mention that the first deploy skips the strategy, that blast radius is bounded by traffic control (pod ratio versus weighted routing), and that progressive delivery complements rather than replaces pre-production testing and feature flags.

## What to build next

Read [[02 - Rollouts Architecture and the Rollout Resource]] to see the controller, the Rollout fields and the reconcile loop that implement the three ingredients. If you already run Argo CD, re-read [[09 - Health Assessment and Lua Health Checks]] with the Rollout health script in mind: you now know what each of its states means operationally.

**Next:** [[02 - Rollouts Architecture and the Rollout Resource]]
