#argocd #rollouts #progressive-delivery #health #sync

# Rollouts with Argo CD

> [!abstract] What you will learn
> - How the two controllers split the work: Argo CD makes the live Rollout match Git, the Rollouts controller turns that desired state into a step-by-step update, and neither writes to the other's fields.
> - How Argo CD v3.6.3 computes the health of a Rollout, line by line, from `resource_customizations/argoproj.io/Rollout/health.lua`, and what `Suspended`, `Progressing` and `Degraded` mean for the Application.
> - Why a Rollout in a sync wave or before a PostSync hook keeps the sync operation running for the whole canary, and why that blocks automated sync of the next commit.
> - What each built-in Rollout action (`resume`, `promote-full`, `abort`, `retry`, `restart`, `pause`, `skip-current-step`) writes, how it differs from the `kubectl argo rollouts` command of the same idea, and which RBAC it needs on both sides.
> - How abort, rollback and self-heal interact: why an aborted Rollout is `Synced` and `Degraded`, and why Argo CD's own rollback is rarely the right tool.
> - Which fields need diff customization when both controllers touch the same objects.

## The problem

Ravi's platform deploys everything through Argo CD. Asha's team adopts Argo Rollouts for `guestbook`. Now two controllers act on the same Rollout. Argo CD applies `spec` from Git and reports health. The Rollouts controller reads `spec`, runs steps, scales ReplicaSets, edits Services and router objects, and writes `status`. Each one can surprise the other:

- A canary waiting at `pause: {}` makes the Application show `Suspended`. Is that a problem or the plan?
- A failed analysis aborts the canary and the cluster goes back to the old version, but Git still says the new one. Is the Application `OutOfSync`? Should self-heal "fix" it?
- An operator wants to promote from the Argo CD UI without cluster credentials. What exactly does the button do?
- A sync with a PostSync smoke test now takes as long as the whole canary, and new commits are not synced in the meantime. Why?

The Argo Rollouts FAQ answers the first-order question: Argo CD "understands the health of Argo Rollouts resources via Argo CD's Lua health check" and "has Lua based Resource Actions that can mutate an Argo Rollouts resource" (`docs/FAQ.md` at v1.10.2). This chapter covers what those two mechanisms do in detail, plus the sync, diff and RBAC consequences.

## Who owns what

```mermaid
flowchart LR
    G["Git: Rollout spec"] -->|"sync applies spec"| R["Live Rollout"]
    R -->|"reads spec"| RC["Rollouts controller"]
    RC -->|"writes status, annotations"| R
    RC -->|"creates and scales"| RS["ReplicaSets, Experiments, AnalysisRuns"]
    RC -->|"edits selectors and weights"| SVC["Services, VirtualService or HTTPRoute"]
    R -->|"health.lua reads status"| CD["Argo CD application controller"]
    CD -.->|"resource actions patch spec or status"| R
    G -->|"sync applies"| SVC
```

| Object or field | Written by | How Argo CD sees it |
|---|---|---|
| Rollout `spec` (template, steps, replicas) | Argo CD, from Git | Diffed; a change is `OutOfSync` |
| Rollout `status` (phase, step index, pause conditions, abort) | Rollouts controller, and some resource actions | Ignored by the diff by default; read by the health check |
| Rollout annotations such as `rollout.argoproj.io/revision` | Rollouts controller | Not in Git and not in the last-applied configuration, so not drift with the default three-way diff ([[02 - How Diffing Works]]) |
| `spec.paused`, `spec.restartAt` | Resource actions or the plugin | Drift only if Git also sets the field |
| ReplicaSets, Experiments, AnalysisRuns | Rollouts controller, owned by the Rollout | Shown as children in the resource tree through owner references; not tracked, never pruned by Argo CD |
| Service selectors (`rollouts-pod-template-hash` key) | Rollouts controller adds a key | An added key absent from Git and last-applied is not drift with the default diff |
| Route weights in a VirtualService, HTTPRoute or Ingress | Rollouts controller changes values that Git also sets | Drift; needs `ignoreDifferences` ([[05 - Traffic Management and Plugins]]) |
| `spec.replicas` of a Rollout under an HPA | The HorizontalPodAutoscaler | Drift if Git sets `replicas` ([[09 - Operating Rollouts]]) |

The Argo Rollouts FAQ is explicit that the Rollouts controller "doesn't read/write anything to Git" and "knows nothing about Git repositories". Argo CD in turn knows nothing about steps; it sees only fields and health.

## How Argo CD computes Rollout health

Argo CD has no Go health check for Rollouts. It uses the Lua script embedded from `resource_customizations/argoproj.io/Rollout/health.lua` ([[09 - Health Assessment and Lua Health Checks]] explains how Lua checks are found and run). In order:

1. **Generation observed?** `isGenerationObserved` compares `status.observedGeneration` with `metadata.generation`. If the Rollouts controller has not yet seen the latest spec, the result is `Progressing`, "Waiting for rollout spec update to be observed". For a Rollout with `workloadRef`, `isWorkloadGenerationObserved` also compares the annotation `rollout.argoproj.io/workload-generation` with `status.workloadObservedGeneration` ([[10 - Migrating Deployments to Rollouts]]). A missing `status` counts as not observed.
2. **`status.phase` present?** Since Rollouts v1.0 the controller records a phase and message, and the script surfaces them directly: `Paused` becomes `Suspended`; `Healthy`, `Progressing` and `Degraded` pass through unchanged. The message is `status.message`.
3. **Fallback for old controllers** (no `status.phase`): `InvalidSpec` condition or a `Progressing` condition with reason `RolloutAborted` or `ProgressDeadlineExceeded` → `Degraded`; `pauseConditions` or `spec.paused` → `Suspended`; then replica counts, the blue-green active selector, and for a canary `stableRS == currentPodHash` decide between `Progressing` and `Healthy`.

So with any current controller, Argo CD's health is the Rollouts controller's own phase. That phase comes from `CalculateRolloutPhase` in `utils/rollout/rolloututil.go` at v1.10.2:

| Rollout situation | Rollout phase and message | Argo CD health |
|---|---|---|
| `InvalidSpec` condition | `Degraded`, "InvalidSpec: …" | `Degraded` |
| Aborted, or progress deadline exceeded | `Degraded`, "RolloutAborted: …" or "ProgressDeadlineExceeded: …" | `Degraded` |
| `spec.paused: true` | `Paused`, "manually paused" | `Suspended` |
| A pause condition (canary pause step, blue-green waiting for promotion, inconclusive analysis or experiment) | `Paused`, the reason, for example "CanaryPauseStep" | `Suspended` |
| `spec.restartAt` not yet honoured | `Progressing`, "rollout is restarting" | `Progressing` |
| Replicas not yet updated or available, steps not finished, cutover pending | `Progressing`, for example "waiting for all steps to complete" | `Progressing` |
| Fully promoted, all replicas available | `Healthy` | `Healthy` |

Application health is the worst counted resource health in the order `Healthy`, `Suspended`, `Progressing`, `Missing`, `Degraded`, `Unknown` (`healthOrder` in `gitops-engine/pkg/health/health.go`). A paused canary therefore makes the whole Application `Suspended` unless something else is worse.

> [!info] Experiments and AnalysisRuns have health checks too
> `resource_customizations/argoproj.io/Experiment/health.lua` and `.../AnalysisRun/health.lua` exist at v3.6.3. They show in the resource tree under the Rollout ([[07 - Experiments]] lists the Experiment mapping). Because they are owned children rather than tracked resources, they appear in the tree but do not count towards the Application's health.

### What `Suspended` and `Degraded` mean in practice

- **`Suspended` is normal during a canary with manual gates.** It is also what the Rollouts FAQ describes: "if a Rollout created by Argo CD is paused, Argo CD detects that and marks the Application as suspended." Alert on `Suspended` that lasts longer than your longest planned pause, not on `Suspended` itself.
- **`Degraded` after an abort is a stable state.** The cluster runs the old version, Git says the new one, and nothing will change until someone pushes a fix, reverts in Git, or retries. Alert on this.
- **`Progressing` while the Rollouts controller is down.** If the controller is not running, `observedGeneration` never catches up after a sync, and Argo CD shows "Waiting for rollout spec update to be observed" indefinitely. If the CRD is missing, the sync itself fails because the kind is unknown.

## Sync, waves and hooks

Argo CD applies the Rollout like any other resource. What happens next depends on whether the sync is single-step or multi-step ([[06 - Sync Phases, Waves and Hooks]]).

`multiStep` in `gitops-engine/pkg/sync/sync_tasks.go` is true when the tasks span more than one wave or phase, which includes any PreSync or PostSync hook. In a multi-step sync, `sync_context.go` keeps a non-hook task "running" until its health is `Healthy` (task succeeded) or `Degraded` (task failed). `Progressing` and `Suspended` keep it running, and the next wave or phase waits.

```mermaid
sequenceDiagram
    participant CD as "Argo CD sync"
    participant R as "Rollout"
    participant RC as "Rollouts controller"
    CD->>R: "Wave 0: apply new spec.template"
    RC->>R: "Step 0 setWeight 20, phase Progressing"
    CD->>CD: "Wave 0 task running, wait"
    RC->>R: "Step 1 pause, phase Paused"
    CD->>CD: "Health Suspended, still running"
    Note over CD,RC: "A human resumes, steps continue for minutes or hours"
    RC->>R: "All steps done, phase Healthy"
    CD->>CD: "Wave 0 succeeded, start PostSync hooks"
```

The consequences:

| Setup | Behaviour |
|---|---|
| Rollout in the only wave, no hooks, nothing pruned with `PruneLast` | Single-step. Argo CD applies and the operation ends `Succeeded` at once. The canary runs afterwards; only health tracks it |
| Rollout in an early wave, more resources in later waves | Later waves wait for the whole canary. A `pause: {}` step holds them until someone promotes |
| PostSync hook (for example a smoke-test Job) | Runs only after the Rollout is `Healthy`, which is after the last step. Useful to test the fully promoted version, useless as a canary gate |
| Rollout aborts during a multi-step sync | Health `Degraded` fails the task, so the sync operation fails; with `retry` configured, Argo CD retries the sync ([[07 - Automated Sync, Self-Heal and Prune]]) |

> [!danger] A long-running sync blocks automated sync of the next commit
> While an operation is in progress, `autoSync` in `controller/appcontroller.go` logs "Skipping auto-sync: another operation is in progress" and does nothing. A multi-step sync waiting on a canary with a manual pause therefore stops every later commit from being synced until the canary finishes, the sync is terminated (`argocd app terminate-op`), or the sync timeout fires. The application controller's `--sync-timeout` (`controller.sync.timeout.seconds` in `argocd-cmd-params-cm`) defaults to `0`, no timeout. Keep Rollouts in a single-step sync, or in the last wave with no PostSync hooks, unless you want the sync to span the rollout.

Two more sync interactions:

- **A new commit during a canary.** The sync changes `spec.template` again. The Rollouts controller creates a new canary ReplicaSet and restarts the steps from 0 ([[04 - Canary Deployments]]). A commit that changes only something else in the Application leaves the Rollout alone.
- **Pruning ConfigMaps and Secrets.** If the Rollout mounts a ConfigMap whose name carries a content hash, a new version creates a new ConfigMap and the old one is pruned at the same sync. An abort or experiment that needs the old pods then finds the old ConfigMap gone. The Rollouts best-practices page recommends the sync option `argocd.argoproj.io/sync-options: PruneLast=true` on such ConfigMaps and Secrets (`docs/best-practices.md` at v1.10.2). `PruneLast` moves the prune into an extra wave after the last `Sync`-phase wave ([[05 - Sync Options]]). When there is something to prune, that makes the sync multi-step: the old ConfigMap is deleted only after the Rollout is `Healthy`, which is after its last step. That is exactly what the best practice wants, at the price of the long-running operation described above. If the Rollout aborts, its task fails on `Degraded` and the operation fails before the prune wave runs.

## Resource actions for Rollouts

Argo CD v3.6.3 ships seven actions for `argoproj.io/Rollout` in `resource_customizations/argoproj.io/Rollout/actions/`. [[10 - Resource Actions]] explains how actions are discovered, authorised and applied; this section covers what each Rollout action does.

| Action | Lua writes | Enabled when (`discovery.lua`) | Nearest `kubectl argo rollouts` command |
|---|---|---|---|
| `resume` | Clears `status.pauseConditions` if any, sets `spec.paused: false` if it was true | A pause condition exists, or `spec.paused` is true | `promote` at a pause |
| `promote-full` | `status.promoteFull: true` (Rollouts v0.10 and later, detected by a numeric `observedGeneration`) | An update is in progress (`currentPodHash != stableRS`) | `promote --full` |
| `abort` | `status.abort: true` | An update is in progress and not already aborted | `abort` |
| `retry` | Removes `status.abort` | An update is in progress and aborted | `retry rollout` |
| `restart` | `spec.restartAt` = current UTC time | Always | `restart` |
| `pause` | `spec.paused: true` | Update in progress, not aborted, not already paused | `pause` |
| `skip-current-step` | Clears pause conditions and sets `status.currentStepIndex` to the next step, if not past the last step | Canary with steps and a status, not at the end | `promote` with no pause in effect |

> [!warning] `resume` is not the same as `kubectl argo rollouts promote`
> The plugin's `promote` (`pkg/kubectl-argo-rollouts/cmd/promote/promote.go`) does three different things depending on state: at a pause it clears the pause; for an inconclusive step analysis it also advances the step index and clears `controllerPause`; with nothing paused it advances the step index. Argo CD's `resume` only clears pause conditions and `spec.paused`; it never moves the step index. Use `skip-current-step` when you mean "move past this step", and know that it skips whatever the step was, analysis included.

The Argo Rollouts FAQ at v1.10.2 still says Argo CD has "two available custom actions … resume and restart". That page is out of date; the Argo CD source at v3.6.3 has the seven above, and `docs/operator-manual/resource_actions_builtin.md` lists them.

### How the patch reaches the Rollout

The API server runs the Lua script on the live object, computes a JSON merge patch between the live and the returned object, and splits it (`patchResource` and `splitStatusPatch` in `server/application/application.go`). The Rollout CRD declares a status subresource (`subresources.status` in `manifests/crds/rollout-crd.yaml`), so:

- `abort`, `retry`, `promote-full` and `skip-current-step` change only `status`: one PATCH to `/status`.
- `resume` with a pause condition changes both: the whole patch goes to `/status` (which applies only the status part), then the `spec` part goes as a normal patch.
- `restart` and `pause` change only `spec`: one normal patch.

### RBAC on both sides

An action passes two authorisation layers:

1. **Argo CD RBAC**: `applications`, `action/argoproj.io/Rollout/<action>`, `<project>/<app>`. The Argo CD upgrade notes for 2.8 show the per-action form, for example `p, role:action-runner, applications, action/argoproj.io/Rollout/resume, *, allow` (`docs/operator-manual/upgrading/2.7-2.8.md`). `action/*` grants every action, including `promote-full` and `abort`.
2. **Kubernetes RBAC** of whoever sends the patch: Argo CD's application controller service account by default, or, with impersonation on, the AppProject's destination service account, which since v3.5 is also used for resource actions (`docs/operator-manual/upgrading/3.4-3.5.md`). It needs `patch` on `rollouts` and, for status actions, on `rollouts/status`.

> [!danger] `promote-full` and `skip-current-step` bypass your quality gates
> `promote-full` skips every remaining step, analysis and pause. `skip-current-step` skips the current step, even an `analysis` or `experiment` step. Anyone holding those Argo CD actions on an application can release a version that analysis would have rejected. Grant `resume` and `abort` widely if you like; grant `promote-full` and `skip-current-step` like production deploy rights.

## Abort, rollback and self-heal

What happens when a canary fails, step by step, with automated sync and self-heal on:

1. Git and the live Rollout both say version N+1. The Rollouts controller aborts: traffic and replicas go back to version N, `status.abort` is true, phase `Degraded`.
2. Argo CD compares Git with the live `spec`. Both still say N+1, so the Application is **`Synced`** and **`Degraded`**. Self-heal has nothing to do: the difference is in `status`, which the diff ignores. The Rollouts FAQ describes the same sequence and states there is no endless loop.
3. To go forward, push N+2; the new template starts a fresh rollout. To go back, revert Git to N; the template now equals the stable ReplicaSet's, and the Rollouts controller skips all steps ("Rollback to stable ReplicaSets"), so the revert is immediate. To try N+1 again unchanged, run the `retry` action.

```mermaid
flowchart TD
    A["Abort: cluster on N, Git on N+1"] --> B{"What next?"}
    B -->|"push N+2"| C["New canary from step 0"]
    B -->|"revert Git to N"| D["Template equals stable, steps skipped, Healthy"]
    B -->|"retry action"| E["status.abort removed, steps restart for N+1"]
    B -->|"argocd app rollback"| F["Only with automated sync off, leaves Git and cluster disagreeing"]
```

Argo CD's own rollback (`argocd app rollback`) syncs an earlier Git revision from the Application's history. The API server refuses it while automated sync is enabled ("rollback cannot be initiated when auto-sync is enabled", `server/application/application.go`). The Rollouts FAQ calls the two rollbacks "completely unrelated" and says that with Argo Rollouts you normally do not need Argo CD's rollback command: the Rollouts abort already put the cluster back, and the GitOps way forward is a commit.

### Self-heal and the fields actions touch

Actions change fields that Git normally does not set:

- `pause` and `resume` set `spec.paused`; `restart` sets `spec.restartAt`. If the Git manifest does not contain those fields, the default client-side three-way diff does not report them, and self-heal leaves them alone ([[10 - Resource Actions]] explains the rule). If Git sets `paused: false` explicitly, the `pause` action makes the Application `OutOfSync` and self-heal undoes it within seconds.
- `abort`, `retry`, `promote-full` and `skip-current-step` change only `status`, which the diff ignores.
- With server-side diff, the outcome depends on field ownership; check the diff before relying on either behaviour ([[02 - How Diffing Works]]).

> [!tip] Do not put `paused` in Git
> Leaving `spec.paused` out of the manifest keeps the "pause" action usable without fighting self-heal. Express planned pauses as `pause` steps instead.

## Diff customization you will need

- **Route weights.** Ignore the weight fields the controller writes on VirtualServices, HTTPRoutes or Ingress annotations, with `RespectIgnoreDifferences=true` so self-heal does not write them back. The exact paths per router are in [[05 - Traffic Management and Plugins]].
- **Pod template normalization.** Argo CD already treats `spec.template.spec` of `argoproj.io/Rollout` as a Kubernetes `PodSpec` for diffing, so `cpu: 100m` versus `cpu: 0.1` does not show as drift. `ensureDefaultCRDsConfigured` in `util/argo/normalizers/knowntypes_normalizer.go` registers it unless you configure that kind yourself; the snippet in `docs/user-guide/diffing.md` is therefore the default ([[03 - Diff Customization and ignoreDifferences]]).
- **Replicas under an HPA**, and the scaled-down Deployment behind a `workloadRef`: see [[09 - Operating Rollouts]] and [[10 - Migrating Deployments to Rollouts]].

## Example

Ravi's Application for `guestbook`: automated sync with self-heal, the Rollout and its VirtualService in a single-step sync (no waves, no hooks), the Istio weights ignored, and an AppProject role that lets release managers resume and abort but not skip gates.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: guestbook
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/guestbook/deploy.git
  destinations:
    - server: https://prod.example.com
      namespace: guestbook
  roles:
    - name: release-manager
      description: Resume, abort and retry canaries; no full promotion
      groups:
        - guestbook-release-managers
      policies:
        - p, proj:guestbook:release-manager, applications, get, guestbook/*, allow
        - p, proj:guestbook:release-manager, applications, action/argoproj.io/Rollout/resume, guestbook/*, allow
        - p, proj:guestbook:release-manager, applications, action/argoproj.io/Rollout/abort, guestbook/*, allow
        - p, proj:guestbook:release-manager, applications, action/argoproj.io/Rollout/retry, guestbook/*, allow
        - p, proj:guestbook:release-manager, applications, action/argoproj.io/AnalysisRun/terminate, guestbook/*, deny
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
spec:
  project: guestbook
  source:
    repoURL: https://git.example.com/guestbook/deploy.git
    targetRevision: main
    path: prod
  destination:
    server: https://prod.example.com
    namespace: guestbook
  ignoreDifferences:
    - group: networking.istio.io
      kind: VirtualService
      name: guestbook
      jqPathExpressions:
        - .spec.http[].route[].weight
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - RespectIgnoreDifferences=true
      - ApplyOutOfSyncOnly=true
    retry:
      limit: 3
```

How a release looks from Argo CD:

1. Asha merges `image: registry.example.com/guestbook:1.6.0`. Argo CD syncs; the operation ends `Succeeded` at once, because the sync is single-step.
2. The Rollout runs `setWeight: 20`; the Application is `Synced` and `Progressing`. The VirtualService weights change, but the diff ignores them, so it stays `Synced`.
3. At `pause: {}` the Application turns `Suspended`. A member of `guestbook-release-managers` opens the Rollout in the UI and runs `resume` (or `argocd app actions run guestbook resume --kind Rollout --resource-name guestbook`). The API server patches `/status` to clear the pause condition.
4. An analysis step fails. The Rollouts controller aborts; the Application is `Synced` and `Degraded`. The release manager can `retry`, but not `promote-full`: that action is not granted. Asha reverts the commit; the Rollout skips its steps back to stable and the Application returns to `Healthy`.

> [!info] Built from
> `resource_customizations/argoproj.io/Rollout/health.lua` and `actions/*` at `argo-cd` v3.6.3, `docs/operator-manual/upgrading/2.7-2.8.md`, `docs/user-guide/diffing.md`, and `argo-rollouts` `docs/FAQ.md`, `docs/best-practices.md` and `docs/features/traffic-management/istio.md` at v1.10.2. The AppProject and Application were validated against the v3.6.3 CRDs.

## Under the hood

**Health.** The application controller computes health for every live resource during reconciliation. For a Rollout, `health.GetResourceHealth` finds no Go check, so the Lua VM (`util/lua/lua.go`, `GetHealthScript` then `ExecuteHealthLua`) loads the script: a `resource.customizations.health.argoproj.io_Rollout` key in `argocd-cm` if you set one, otherwise the embedded `resource_customizations/argoproj.io/Rollout/health.lua`. The script's table is decoded into a `HealthStatus`; an unknown status string becomes `Unknown`. Health is aggregated into `status.health` of the Application.

**Sync.** `gitops-engine/pkg/sync/sync_context.go` applies the Rollout in its wave. On each later pass, for running non-hook tasks it calls `health.GetResourceHealth` on the live object: `Healthy` marks the task succeeded, `Degraded` failed, anything else leaves it running. If `multiStep()` is true, running tasks block the next wave. Hooks use `getOperationPhase`, where `Progressing` and `Suspended` also mean running.

**Actions.** `ListResourceActions` runs `discovery.lua` and returns the enabled flags. `RunResourceActionV2` checks `action/argoproj.io/Rollout/<name>` in Argo CD RBAC, fetches the live Rollout, runs `actions/<name>/action.lua`, and `patchResource` sends the merge patch, status part first to `/status`. The Rollouts controller sees the change through its informer and reacts on its next reconcile: `status.abort` makes `GetCurrentSetWeight` return 0; `status.promoteFull` makes `syncRolloutStatusCanary` clear pauses and `shouldFullPromote` return "Full promotion requested"; cleared pause conditions let a pause step complete; a new `spec.restartAt` starts the pod restarter ([[09 - Operating Rollouts]]).

**Rollouts side.** The Rollouts controller never contacts Argo CD. It records `status.observedGeneration`, the phase and the message (`persistRolloutStatus` and `CalculateRolloutPhase`) precisely so that tools such as Argo CD can read a single field.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Application `Suspended` for hours | Canary at a `pause: {}` step or blue-green waiting for promotion | Expected; resume or promote, and alert on duration rather than state |
| Application `Synced` and `Degraded` after a release | The Rollout aborted (analysis, experiment, progress deadline) | Push a fix, revert in Git, or `retry`; self-heal will not and should not act |
| Later sync waves or PostSync hooks never run | Rollout in an early wave of a multi-step sync, waiting at a pause | Promote; move the Rollout to the last wave or remove hooks |
| New commits are not synced during a canary | Multi-step sync operation still running, so auto-sync is skipped | Single-step sync for Rollouts; `argocd app terminate-op`; a sync timeout |
| Application `Progressing` forever after a sync, "Waiting for rollout spec update to be observed" | Rollouts controller down, or its `--instance-id` does not match the Rollout | Check the controller pods and `argo-rollouts.argoproj.io/controller-instance-id` |
| `resume` in the UI does nothing visible | No pause condition and `spec.paused` false; the Rollout is waiting on something else (analysis, replicas) | Look at the step; use `skip-current-step` only if you mean to skip it |
| Status actions fail only when impersonation is on | Destination service account lacks `patch` on `rollouts/status` | Grant it |
| Route weights flap during every canary | Self-heal re-applying Git weights | `ignoreDifferences` plus `RespectIgnoreDifferences=true` |
| Pausing with the action is undone within seconds | Git sets `spec.paused` explicitly and self-heal is on | Remove `paused` from the manifest |
| `argocd app rollback` refused | Automated sync is enabled | Revert in Git instead |
| Old pods crash after an abort, ConfigMap not found | The hashed ConfigMap of the old version was pruned during the sync | `PruneLast=true` on such ConfigMaps and Secrets, or keep old ones for a while |

## Debugging

- **Health with its message:** `argocd app get guestbook` shows each resource's health and message; the Rollout's message is `status.message` (for example "CanaryPauseStep"). `kubectl get rollout guestbook -o jsonpath='{.status.phase} {.status.message}'` reads the same source.
- **Test the health script offline:** the cases in `resource_customizations/argoproj.io/Rollout/health_test.yaml` and `testdata/` at v3.6.3 show the expected status for each sample Rollout.
- **Actions:** `argocd app actions list guestbook --kind Rollout` shows which actions are enabled right now; `argocd app actions run guestbook abort --kind Rollout --resource-name guestbook` runs one. Each run is recorded as a Kubernetes event with reason `ResourceActionRan` ("ran action resume on resource argoproj.io/Rollout/guestbook") on the Application and on the resource (`RunResourceActionV2` in `server/application/application.go`).
- **Sync operation waiting:** `argocd app get guestbook` shows the operation phase `Running` and the resources still pending; the controller logs "Skipping auto-sync: another operation is in progress" for each skipped auto-sync.
- **Rollouts side:** `kubectl argo rollouts get rollout guestbook` for steps, pause reasons and the ReplicaSet tree; events `RolloutAborted`, `RolloutCompleted`, `RolloutStepCompleted`; metric `rollout_info{phase=...}` ([[09 - Operating Rollouts]]).
- **Argo CD metrics:** `argocd_app_info{health_status="Suspended"}` and `{health_status="Degraded"}` count Applications per health ([[03 - Argo CD Metrics and Alerting]]).

## When to use Argo CD with Rollouts this way

| Need | Use | Why |
|---|---|---|
| Git as the source of desired state, progressive delivery inside the cluster | Argo CD syncs the Rollout, Rollouts runs the steps | Each controller does one job; health connects them |
| Let release managers promote without cluster credentials | Argo CD resource actions with per-action RBAC | Audited, scoped by project, no kubeconfig |
| Fully automated canaries | Analysis steps in the Rollout; no actions needed | Argo CD only observes |
| Smoke tests on the fully promoted version | PostSync hook, accepting a sync that lasts the whole rollout | Hooks run after the Rollout is `Healthy` |
| Ordering releases across many Applications or clusters | ApplicationSet progressive syncs ([[07 - Progressive Syncs]]), which wait for Rollout health | Rollouts work inside one Rollout in one cluster |
| Undo a bad release | Revert in Git (fast rollback in Rollouts) | Keeps Git true; Argo CD rollback needs auto-sync off |

## Sources

- `argo-cd` `resource_customizations/argoproj.io/Rollout/health.lua`, `health_test.yaml` at v3.6.3
- `argo-cd` `resource_customizations/argoproj.io/Rollout/actions/discovery.lua` and `actions/{abort,pause,promote-full,restart,resume,retry,skip-current-step}/action.lua` at v3.6.3
- `argo-cd` `resource_customizations/argoproj.io/Experiment/health.lua`, `resource_customizations/argoproj.io/AnalysisRun/health.lua` at v3.6.3
- `argo-cd` `gitops-engine/pkg/health/health.go` at v3.6.3: `healthOrder`, `IsWorse`
- `argo-cd` `gitops-engine/pkg/sync/sync_context.go` at v3.6.3: running-task health update, `getOperationPhase`; `gitops-engine/pkg/sync/sync_tasks.go`: `multiStep`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `autoSync` ("Skipping auto-sync: another operation is in progress")
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` (`--sync-timeout`) and `docs/operator-manual/argocd-cmd-params-cm.yaml` (`controller.sync.timeout.seconds`) at v3.6.3
- `argo-cd` `server/application/application.go` at v3.6.3: `patchResource`, `splitStatusPatch`, rollback precondition
- `argo-cd` `util/lua/lua.go` at v3.6.3: `ExecuteHealthLua`, `GetHealthScript`
- `argo-cd` `util/argo/normalizers/knowntypes_normalizer.go` at v3.6.3: `ensureDefaultCRDsConfigured`
- `argo-cd` `docs/user-guide/diffing.md`, `docs/operator-manual/upgrading/2.7-2.8.md`, `docs/operator-manual/upgrading/3.4-3.5.md`, `docs/operator-manual/resource_actions_builtin.md` at v3.6.3
- `argo-rollouts` `docs/FAQ.md`, `docs/best-practices.md`, `docs/features/restart.md` at v1.10.2
- `argo-rollouts` `utils/rollout/rolloututil.go` at v1.10.2: `CalculateRolloutPhase`
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/promote/promote.go` at v1.10.2: `getPatches`, `isInconclusive`
- `argo-rollouts` `manifests/crds/rollout-crd.yaml` at v1.10.2 (status and scale subresources)

## Key takeaways

- Argo CD owns the Rollout's `spec` from Git; the Rollouts controller owns `status`, the ReplicaSets and the traffic objects. Health and resource actions are the only bridges.
- Argo CD's Rollout health is the Rollouts controller's own phase, with `Paused` mapped to `Suspended`, after a check that the controller has observed the latest generation.
- In a multi-step sync, a Rollout keeps its wave running until it is `Healthy` or `Degraded`, and auto-sync is skipped while that operation runs. Keep Rollouts in single-step syncs unless that is what you want.
- Argo CD's `resume` only clears pauses; `skip-current-step` and `promote-full` bypass gates and need tight RBAC on both the Argo CD and the Kubernetes side.
- An aborted Rollout is `Synced` and `Degraded`; the fix is a commit, a Git revert (which Rollouts fast-tracks) or `retry`, not self-heal and rarely Argo CD's rollback.
- Ignore controller-written route weights; Rollout pod templates are already normalized.

## Common misconceptions

- **"Argo CD shows `OutOfSync` after an abort."** The difference is in `status`, which is not diffed. The Application is `Synced` and `Degraded`.
- **"Self-heal will roll the canary forward again."** Self-heal re-applies `spec`, which already matches. It cannot clear `status.abort`.
- **"The Argo CD resume button is `kubectl argo rollouts promote`."** It only clears pauses; it never advances the step index.
- **"A Suspended application is broken."** For Rollouts it usually means a planned pause.
- **"A PostSync hook can gate a canary."** It runs after the Rollout is `Healthy`, which is after the last step.
- **"Argo CD needs to be installed for Rollouts to work."** Rollouts is standalone; the FAQ says it "does **NOT** require that you also have installed Argo CD".

## Self-check questions

1. A canary aborts after a failed analysis. What are the Application's sync and health status, and why does self-heal not act?
2. List the three steps of `health.lua` for a current Rollout and the result when the Rollouts controller has not yet observed a new spec.
3. A team puts its Rollout in wave 0 and a PostSync Job that posts to chat. What happens to the sync operation and to commits pushed during the canary?
4. What does Argo CD's `resume` write, and when would you choose `skip-current-step` instead?
5. Which Kubernetes permissions does the account that applies actions need for `abort` and for `restart`?
6. Why is Argo CD's rollback rarely the right response to a failed canary?

> [!success]- Answers
> 1. `Synced` and `Degraded`. Git and the live `spec` both say the new version; the abort lives in `status`, which the diff ignores, so there is nothing to heal. The health script surfaces the Rollout's phase `Degraded` with "RolloutAborted: …".
> 2. Check generation observed (and workload generation for `workloadRef`), else `Progressing` "Waiting for rollout spec update to be observed"; if `status.phase` exists, return it with `Paused` mapped to `Suspended`; otherwise fall back to conditions, pauses and replica checks for very old controllers.
> 3. The sync is multi-step (a PostSync phase exists), so the Rollout's task stays running through every step and pause, and PostSync runs only after the Rollout is `Healthy`. While the operation runs, auto-sync logs "Skipping auto-sync: another operation is in progress", so new commits wait until the canary finishes, the operation is terminated, or a sync timeout fires.
> 4. It clears `status.pauseConditions` and sets `spec.paused: false` if needed. Choose `skip-current-step` when the Rollout is not paused but you want to move past the current step, accepting that it skips an analysis or experiment step too.
> 5. `abort` changes only `status`, so it needs `patch` on `rollouts/status` (the API server sends it to the status subresource). `restart` changes `spec.restartAt`, so it needs `patch` on `rollouts`. The account is the application controller's, or the AppProject's destination service account when impersonation is on.
> 6. The Rollouts abort has already returned the cluster to the stable version. Argo CD's rollback requires automated sync to be off and syncs an older revision without changing Git, so Git and the cluster disagree. A Git revert keeps Git true, and the Rollouts controller treats a revert to the stable template as a fast rollback.

## Exercises

1. Read `resource_customizations/argoproj.io/Rollout/actions/discovery.lua` and predict the enabled actions for: a canary at step 2 of 5 paused by a `pause` step; the same canary after abort; a fully promoted Rollout. Check against `action_test.yaml`.
2. Draw the sync operation timeline for an Application with a ConfigMap in wave -1, a Rollout in wave 0, a Service in wave 1 and a PostSync Job, for a canary with a ten-minute timed pause. Mark when auto-sync would be skipped.
3. Write a custom `resource.customizations.health.argoproj.io_Rollout` override that reports a Rollout paused at a `CanaryPauseStep` as `Healthy` instead of `Suspended`. Then argue whether you should deploy it, considering application health, progressive syncs and alerting.
4. Design the RBAC for three roles (developer, release manager, platform admin) covering Argo CD actions on Rollouts and AnalysisRuns and the Kubernetes permissions of the destination service account under impersonation.

## What changed in your mental model?

Before: Argo CD "deploys" and Rollouts "rolls out", somehow together. After: they are two independent controllers sharing one object along a clear line, `spec` versus `status`. Argo CD's view of a rollout is one Lua script reading the phase the Rollouts controller computes, and its influence is a handful of small patches. Most surprises come from sync mechanics (waves and hooks waiting on health) and from fields both sides write, not from either controller misbehaving.

## Can you explain this to a teammate?

A teammate sees an Application that is `Synced` and `Degraded` after a canary failed and wants to click Sync to "fix it". Explain in two minutes why that does nothing, what state the cluster is in, and the three ways forward.

## Red-team this design

> The platform team wraps every Rollout in a sync with a PreSync database migration Job and a PostSync notification Job. Rollouts use `pause: {}` gates. `spec.paused: false` is set explicitly in the Helm chart "for clarity". All developers get `action/*` on their applications so they can unblock themselves. Self-heal and automated sync are on. When a canary aborts, the runbook says to run `argocd app rollback` to the previous history entry.

What can go wrong?

> [!success]- Discussion
> - **Every sync lasts the whole canary.** With PreSync and PostSync hooks the sync is multi-step, so the Rollout's task runs until `Healthy`. A `pause: {}` gate holds the operation open; meanwhile auto-sync skips every new commit. A hotfix pushed during a paused canary is not deployed.
> - **Pause action fights self-heal.** Because Git sets `paused: false`, the `pause` action creates drift and self-heal unpauses within seconds. Remove the field.
> - **`action/*` is gate bypass.** Developers can `promote-full` and `skip-current-step`, skipping every analysis. Grant `resume`, `abort`, `retry` and `restart` per action; keep the gate-skipping ones for release managers.
> - **Rollback runbook does not work.** `argocd app rollback` is refused while auto-sync is enabled. Even with auto-sync off it leaves Git on the bad version, and the next sync re-deploys it. The right response is a Git revert, which Rollouts fast-tracks.
> - **Migration in PreSync couples schema to the canary.** The migration runs before any canary pod exists and is not undone by an abort; the old version must work with the new schema. That is a version-skew design question, not something Rollouts can solve.

## Common interview and system-design question

*"You run Argo CD and Argo Rollouts together. Walk me through a failed canary and how your team responds."* A strong answer separates the two control loops: Git and Argo CD own the desired spec, Rollouts owns the rollout state. It explains that the abort returns the cluster to stable while Git still holds the new version, that the Application is therefore `Synced` and `Degraded`, and that the correct follow-ups are a fix-forward commit or a Git revert (fast rollback), not self-heal or Argo CD's rollback. It covers how humans intervene (resource actions with per-action RBAC, impersonation and `rollouts/status` permissions), how health surfaces pauses as `Suspended`, and the sync design that avoids long-running operations blocking later commits. Strong candidates mention diff customization for router weights and alerting on long `Suspended` and any `Degraded`.

## What to build next

Read [[09 - Operating Rollouts]] for the day-two side: autoscaling, restarts, rollback windows, anti-affinity, the dashboard, the kubectl plugin and the controller's metrics.

**Next:** [[09 - Operating Rollouts]]
