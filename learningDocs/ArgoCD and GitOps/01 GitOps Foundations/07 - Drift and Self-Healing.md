#argocd #gitops #sync #diff

# Drift and self-healing

> [!abstract] What you will learn
> - What drift is in the OpenGitOps sense, and how it differs from an intended change to the desired state.
> - Where drift comes from: people, other controllers, admission webhooks, deletion, out-of-band resources and artifacts that change behind a fixed name.
> - Why a GitOps agent can only see the drift it compares, and the blind spots that follow: unmanaged resources, fields Git never mentions, ignored fields and anything outside the cluster.
> - The four responses to drift (revert, report, delegate, adopt) and how field ownership decides between them.
> - What self-healing is as a control-loop idea, what Argo CD's self-heal does and does not do, and why it backs off instead of fighting forever.
> - How to handle incidents and hotfixes without either fighting the agent or switching it off and forgetting.

## The problem

It is Friday evening and `checkout` in `prod` is slow. Ravi runs `kubectl scale deployment checkout --replicas=10` and `kubectl set env deployment/checkout CACHE_TTL=30`. Things improve. Thirty seconds later the Deployment is back at 3 replicas and the variable is gone, because Argo CD's self-heal put Git's values back. Ravi turns automated sync off for the Application, applies his changes again and goes home.

Three weeks later nobody remembers. Automation is still off, so the next five commits are not deployed. Someone has also created a `checkout-debug` Deployment by hand, which Argo CD does not report at all. And a horizontal pod autoscaler that Asha added has been fighting a hard-coded `replicas: 3` in Git every few minutes since it was created.

All of these are drift: the cluster moved away from what Git declares. Some of it Argo CD undid, some it never saw, some it fought over, and some it reported while nobody listened. This chapter is about the ideas behind detecting and correcting drift: what counts, what an agent can see, what it should do, and how a team decides. The mechanics are in the Argo CD part: [[07 - Automated Sync, Self-Heal and Prune]] for self-heal, [[02 - How Diffing Works]] for what the comparison sees, and [[12 - Reconciliation Timing and Webhooks]] for when it looks.

## What drift is

[[01 - What GitOps Is]] introduced the OpenGitOps glossary (OpenGitOps is the CNCF working group's vendor-neutral definition of GitOps). Its v1.0.0 definition of drift is:

> When a system's actual state has moved or is in the process of moving away from the desired state, this is often referred to as drift.

The reconciliation entry names the two reasons actual and desired state can diverge:

> Divergence could be due to the actual state unintentionally drifting from the desired state declarations, or a new desired state declaration version having been changed intentionally.

So there are two directions of change. A **desired-state change** moves the target: a commit, a promotion ([[06 - Environments and Promotion Models]]). **Drift** moves reality away from a target that did not change. A GitOps agent sees both as the same thing, a difference between two levels ([[02 - Desired State and Reconciliation Loops]]), and Argo CD reports both the same way: the Application is `OutOfSync`. The difference matters for what you do next. A desired-state change should be applied. Drift needs a decision: undo it, report it, hand the field to its real owner, or accept it into Git.

```mermaid
flowchart LR
    G["Desired state in Git"] -->|"intended change: a commit"| D{"Divergence"}
    L["Live state in the cluster"] -->|"drift: edits, controllers, deletions"| D
    D --> S["Argo CD: OutOfSync"]
    S --> P{"Drift policy"}
    P -->|"revert"| R["Self-heal re-applies Git"]
    P -->|"report"| A["Alert, a person decides"]
    P -->|"delegate"| I["Ignore the field, another controller owns it"]
    P -->|"adopt"| C["Commit the live value to Git"]
```

Drift detection is a feature that only declarative, continuously reconciled systems can have at all. A push pipeline compares nothing between runs, so drift is invisible until the next run overwrites it ([[03 - Push vs Pull Delivery]]). The Argo CD documentation lists "Automated configuration drift detection and visualization" among its features (`docs/index.md` at v3.6.3).

## Where drift comes from

| Source | Example | Is it really drift? |
|---|---|---|
| A person editing live objects | `kubectl edit`, `kubectl scale`, a dashboard's "edit YAML" button, a debugging session left behind | Yes. The classic case, usually during an incident |
| Another controller doing its job | A horizontal pod autoscaler (HPA, the controller that sets `replicas` from load) changing `spec.replicas`; an operator writing fields of the objects it manages | Only if Git also declares that field. Otherwise it is a second owner working as designed |
| A mutating admission webhook (a hook that rewrites objects as the API server accepts them) | A service mesh injecting a sidecar; a policy engine adding labels or resource limits | Apparent drift. The live object differs from Git on every apply, by design |
| API server defaulting and normalization | `strategy`, `dnsPolicy`, `cpu: 1000m` stored as `1` | No. The diff is built to ignore it ([[02 - How Diffing Works]]) |
| Deletion | Someone deletes a ConfigMap; a namespace is removed by mistake | Yes, for objects Argo CD manages. Pods deleted by a node failure are not: the ReplicaSet controller replaces them, and Argo CD only sees the effect through health |
| Out-of-band creation | A `checkout-debug` Deployment created by hand next to managed ones | Yes in spirit, but it is not part of any desired state, so nothing compares it |
| An artifact that changes behind a fixed name | A mutable image tag such as `:latest` re-pushed in the registry; a Helm chart with a floating dependency | Drift of behaviour without drift of manifests. The live spec still matches Git exactly |
| An attacker | Mallory, with stolen cluster credentials, swaps an image | Yes, and the most important case to detect rather than only revert |

Two lessons come out of this table. First, much of what looks like drift is a second legitimate writer, and the fix is to decide who owns the field, not to fight. Second, some drift cannot be detected by comparing manifests at all. That is why [[06 - Environments and Promotion Models]] insists on promoting immutable things (image digests, exact chart versions): a digest cannot change behind your back.

## You only see what you compare

A GitOps agent detects drift by comparing the desired objects with the live objects. Anything outside that comparison is invisible, however wrong it is. For Argo CD, three questions decide whether a change is seen:

```mermaid
flowchart TD
    Ch["Something changed in the cluster"] --> Q1{"Is the object managed by an Application?"}
    Q1 -->|"no"| O["Invisible, unless orphaned-resource monitoring is on for the project"]
    Q1 -->|"yes"| Q2{"Does Git declare the changed field?"}
    Q2 -->|"no"| N["Not a difference: applying Git would not change it"]
    Q2 -->|"yes"| Q3{"Is the field ignored by a diff rule?"}
    Q3 -->|"yes"| IG["Not a difference, by configuration"]
    Q3 -->|"no"| OOS["Resource OutOfSync, Application OutOfSync"]
```

**Is the object managed?** Argo CD compares only resources that belong to an Application ([[04 - Resource Tracking]]). A Deployment created by hand in the same namespace is not compared with anything. The AppProject setting `orphanedResources` makes the controller list such top-level namespaced resources in each Application's destination namespace and, with `warn: true`, add an `OrphanedResourceWarning` condition ([[11 - Orphaned Resources, Finalizers and Application Deletion]]). It is off by default and has a cost: the docs warn that "Enabling orphaned resource monitoring has performance implications" (`docs/user-guide/orphaned-resources.md`).

**Does Git declare the field?** Argo CD's diff asks "if I applied the desired manifest now, would the live object change?" ([[02 - How Diffing Works]]). A field that Git never mentions would not be changed by an apply, so it is not a difference. Someone who *adds* a `nodeSelector` or an extra container argument by hand is therefore not detected, while someone who *changes* a value Git sets is. The rule is simple and worth remembering: **only declared fields are guarded**. If a field matters, declare it in Git, even at its default value.

**Is the field ignored?** `ignoreDifferences` rules, `resource.customizations` and the default rule that ignores `status` remove fields from the comparison on purpose ([[03 - Diff Customization and ignoreDifferences]]). Every ignore rule is a deliberate blind spot. Resources listed in `resource.exclusions` in `argocd-cm` are not watched at all.

Two blind spots lie outside these questions:

- **Anything outside the cluster's API.** Data in databases and volumes, cloud resources managed by other tools, DNS records, and secrets in an external store are not Kubernetes objects Argo CD compares. The OpenGitOps desired state excludes "persistent application data" for this reason ([[01 - What GitOps Is]]).
- **Applications the controller has been told to skip.** The Alpha `argocd.argoproj.io/skip-reconcile` annotation stops all processing of an Application, including comparison ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).

### How quickly drift is seen

Detection of live changes is fast. The controller's cluster cache watches every managed resource, and a change to one triggers a cheap comparison against the revision Argo CD already has, without going back to Git ([[02 - Desired State and Reconciliation Loops]]). Drift is typically detected within seconds. The periodic Git check (120 to 300 seconds apart with defaults, [[12 - Reconciliation Timing and Webhooks]]) governs how quickly *desired-state changes* are seen, not drift. The periodic check is still the safety net for drift if a watch event is lost.

## Four responses to drift

Detecting drift is the easy half. The hard half is deciding what should happen. There are four answers, and a mature setup uses all of them for different fields.

| Response | What happens | In Argo CD | Good for |
|---|---|---|---|
| **Revert** | The agent re-applies the desired state | Automated sync with `selfHeal: true` | Fields where Git is the only legitimate writer: images, config, RBAC, network policies |
| **Report** | The agent marks the difference and a person decides | `OutOfSync` status, alerts on metrics or notifications, no self-heal | Production where humans sometimes act live and must reconcile Git afterwards |
| **Delegate** | The field is given to another owner and removed from the comparison | Remove the field from Git, or ignore it with `ignoreDifferences` (plus `RespectIgnoreDifferences=true` so syncs leave it alone too) | `replicas` under an HPA, webhook-injected sidecars, operator-written fields |
| **Adopt** | The live value becomes the new desired state | A commit to Git, after which the app is `Synced` again | A hotfix that turned out to be right |

### Every field needs exactly one owner

The choice between revert and delegate is a question about ownership. Kubernetes server-side apply makes ownership explicit: the API server records, for every field, which *field manager* last asserted its value, in `metadata.managedFields`. The Kubernetes documentation defines what owning a field means ([Server-Side Apply](https://kubernetes.io/docs/reference/using-api/server-side-apply/), read 2026-11-30):

> For a user to manage a field, in the Server-Side Apply sense, means that the user relies on and expects the value of the field not to change.

Two writers that both rely on a field's value cannot both be satisfied. If Git declares `replicas: 3` and an HPA sets it from load, one of them must give the field up. Self-heal does not settle that argument; it just makes both writers repeat themselves. So the rule for drift policy is: for each field, name one owner. If the owner is Git, revert drift. If the owner is another controller, take the field out of Git's hands. If the owner is a person during an incident, that is a temporary exception that must end with either adopt or revert.

### Report is not a weaker revert

Report-only is a real design, not just "self-heal turned off". It keeps the human in the loop, preserves live evidence for an investigation, and avoids surprising an on-call engineer. Its cost is that drift persists until someone acts. With Argo CD, that persistence has a limit you should know: the next full sync re-applies every resource of the application, not only those that are out of sync (unless `ApplyOutOfSyncOnly=true` is set, [[05 - Sync Options]]). So a live edit to a declared field survives only until the next commit for that application, or the next manual sync, quietly overwrites it. The auto-sync docs warn about a related case: "Disabling self-heal does not guarantee that live cluster changes in multi-source applications will persist" (`docs/user-guide/auto_sync.md`). If a live change must survive, adopt it into Git.

## Self-healing

Self-healing is principle 4 taken literally: agents "continuously observe actual system state and attempt to apply the desired state" ([[01 - What GitOps Is]]), whether or not the desired state just changed. A self-healing system treats drift exactly like a new commit: there is a difference, so it acts.

In Argo CD, self-heal is the `selfHeal` switch of automated sync. The concepts that matter at this level, all detailed in [[07 - Automated Sync, Self-Heal and Prune]]:

- **It is off by default, and needs automated sync.** Automated sync alone applies new commits but leaves live edits to an already-synced commit alone. The docs say: "By default, changes that are made to the live cluster will not trigger automated sync."
- **It repairs, it does not redeploy.** A self-heal sync applies only the resources that are not `Synced`. Because it is a selective sync, it runs no hooks (no `PreSync` migrations, no `PostSync` smoke tests) and adds no entry to the deployment history.
- **It uses feedback.** OpenGitOps says actions should be "taken based on policies around feedback from the system and previous reconciliation attempts". Argo CD spaces repeated self-heals of the same revision with an exponential back-off: the first repair is immediate, later ones wait 2, 6, 18, 54 and 162 seconds after the previous sync finished, and then every 300 seconds. The back-off counter resets only when a sync that is not a self-heal runs. A flag that once reset it after a quiet period, `--self-heal-backoff-cooldown-seconds`, is still parsed at v3.6.3 but has no effect.
- **It stops at failures.** If the last sync of a revision failed, automated sync, self-heal included, does not try that revision again until something changes.

```mermaid
sequenceDiagram
    participant Ravi
    participant K8s as "Kubernetes API"
    participant Argo as "Argo CD controller"
    Ravi->>K8s: "kubectl scale deployment checkout --replicas=10"
    K8s-->>Argo: "watch event: managed Deployment changed"
    Argo->>Argo: "compare with the synced revision: OutOfSync"
    Argo->>Argo: "already synced, selfHeal on, back-off elapsed"
    Argo->>K8s: "apply only Deployment checkout, no hooks"
    Note over Argo,K8s: "a second writer would now repeat: 2 s, 6 s, 18 s ... then every 300 s"
```

### What self-healing is not

- **Not a backup.** Re-applying a deleted PersistentVolumeClaim creates a new, empty volume. Data is outside the desired state.
- **Not a referee.** Against another controller it loses slowly instead of quickly. The back-off turns a hot loop into a sync every five minutes; it does not end the fight. Only an ownership decision does.
- **Not a security control on its own.** It reverts Mallory's edit to a declared field, which limits how long a change lives. It also overwrites the evidence, does nothing about fields Git does not declare or resources nobody manages, and an attacker with enough cluster access can change the Application itself. Treat drift as a signal to alert on, and keep the Kubernetes audit log (the API server's record of who did what; it is off unless the API server is started with an audit policy, [Auditing](https://kubernetes.io/docs/tasks/debug/debug-cluster/audit/), read 2026-11-30) to know who caused it. [[01 - Argo CD Security Model and Hardening]] covers the controls.
- **Not faster Git.** Self-heal reacts to the cluster within seconds. New commits are still picked up on the Git cadence or by webhook.

## Drift during incidents

Self-heal and incident response collide. An on-call engineer under pressure changes something live, the agent puts it back, and the engineer's next move is usually to switch the agent off. That switch-off is the real risk: it is easy to forget, and it silently stops all deployments for the application. A team should decide in advance how live changes are made during incidents.

| Approach | How | Trade-off |
|---|---|---|
| **Git first, fast** | The hotfix is a commit with an expedited review path; automation deploys it | Keeps every principle. Needs a review path that works at 3 a.m. ([[04 - Git as the Source of Truth]]) |
| **Freeze automation with a deny sync window** | A deny window on the project blocks automated syncs, self-heal included; `manualSync: true` keeps manual syncs possible ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]) | Scheduled and visible; it ends by itself. Needs project edit rights |
| **Disable automated sync on one Application** | `argocd app set checkout --sync-policy none`, or edit `spec.syncPolicy` | Fast, but easy to forget. It removes the whole `automated` block, so the `prune` and `selfHeal` choices are lost and must be set again afterwards (`SetAppSpecOptions` in `cmd/util/app.go`). For Applications generated by an ApplicationSet the edit is undone unless the ApplicationSet allows it ([[06 - Controlling Resource Modification and Deletion]]) |
| **Skip reconcile** | The Alpha `skip-reconcile` annotation | Wrong tool. It also stops status, health and drift detection, so the application disappears from every safety net |

Whichever approach is used, the incident is not closed until Git and the cluster agree again: the live change is either committed (adopt) or reverted (self-heal turned back on, or a manual sync). An alert on Applications whose automated sync has been off for longer than a day catches the forgotten cases.

> [!warning] "Turn off self-heal in prod" is a policy, not a fix
> Running production without self-heal is a legitimate choice (report-only). Running it without self-heal *and* without anyone watching `OutOfSync` is not: drift then accumulates exactly as it did before GitOps, with a nicer dashboard.

## Example

Asha owns `checkout`. Ravi and she agree a drift policy per field before turning on automation:

| Field or object | Owner | Policy |
|---|---|---|
| Container image, environment variables, ConfigMaps, Service, NetworkPolicy | Git | Revert (self-heal) |
| `spec.replicas` of the Deployment | HPA | Delegate: ignored in the diff and respected by syncs |
| Sidecar injected by the mesh webhook | Mesh | Delegate: an added container that Git never declares is not compared; if the webhook rewrites fields Git does declare, ignore those explicitly (or use server-side diff, which drops webhook mutations by default) |
| `checkout-tls` Secret created by cert-manager | cert-manager | Not in Git; excluded from orphan warnings |
| Any other resource created by hand in the namespace | Nobody | Report: orphan warning, then delete or adopt |

The AppProject turns on orphan monitoring for the project and exempts the certificate Secret:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/shop/deploy.git
  destinations:
    - name: prod
      namespace: checkout
  orphanedResources:
    warn: true
    ignore:
      - group: ""
        kind: Secret
        name: checkout-tls*
```

The Application reverts drift on everything Git declares, except the field it delegates to the HPA:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: checkout/overlays/prod
  destination:
    name: prod
    namespace: checkout
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - RespectIgnoreDifferences=true
  ignoreDifferences:
    - group: apps
      kind: Deployment
      name: checkout
      jsonPointers:
        - /spec/replicas
```

How each drift from the opening story now plays out:

- **Ravi changes `CACHE_TTL` live.** The variable is declared in Git, so the Deployment goes `OutOfSync` within seconds and self-heal reverts it. If Ravi needs it, he commits it. If he needs it *now*, the team's incident procedure (a deny window with `manualSync`) is used, and the follow-up ticket is "adopt or revert".
- **The HPA scales to 7 replicas.** `/spec/replicas` is ignored, so the app stays `Synced`, and `RespectIgnoreDifferences=true` stops the next commit's sync from resetting it to Git's value.
- **Someone creates `checkout-debug` by hand.** It is not managed, so it is not `OutOfSync`, but the Application gets an `OrphanedResourceWarning` condition and the debug Deployment shows under "Show Orphaned" in the UI.
- **Someone adds a `nodeSelector` by hand.** Git does not declare it, so nothing is detected. If node placement matters for `checkout`, the fix is to declare it in Git.

> [!info] Built from `docs/user-guide/auto_sync.md`, `docs/user-guide/orphaned-resources.md`, `docs/user-guide/diffing.md` and `docs/user-guide/sync-options.md` at v3.6.3. Both resources were validated against the v3.6.3 CRDs (custom resource definitions, the schemas Kubernetes uses to check a resource's fields). The policy table is an illustration of the method, not an Argo CD feature.

## Under the hood

The path of one drift, from a live edit to a repair, at concept level. All paths are in `argo-cd` at v3.6.3; the detail is in the chapters linked at each step.

1. **The watch sees the change.** `controller/cache/cache.go`, `(*liveStateCache).handleResourceUpdated`, runs for every update from a destination cluster's watch. If `ignoreResourceUpdates` rules say none of the watched fields changed, it drops the event ("Ignoring change of object because none of the watched resource fields have changed", debug level). Otherwise `appsToNotify` finds the Applications the object belongs to ([[06 - The Cluster Cache]]).
2. **A cheap comparison is requested.** `controller/appcontroller.go`, `handleObjectUpdated`, requests a refresh at level `CompareWithRecent` for a managed resource (and only a tree refresh for anything else), logging "Requesting app refresh caused by object update". `CompareWithRecent` compares against the revision of the last comparison, so Git is not contacted ([[05 - The Application Controller]]).
3. **The diff decides whether it counts.** `processAppRefreshQueueItem` calls `CompareAppState` in `controller/state.go`, which diffs each managed resource after ignore rules and normalization. Only a difference that an apply would change makes the resource `OutOfSync` ([[02 - How Diffing Works]]).
4. **Orphans are found while building the tree.** `getResourceTree` in `controller/appcontroller.go` walks the top-level resources in the destination namespace that belong to no Application and that the project permits. It does this only when the project has an `orphanedResources` block. With `warn: true` it sets the condition with the message `Application has <n> orphaned resources`; with or without `warn` it sets the gauge `argocd_app_orphaned_resources_count` (zero when monitoring is off).
5. **The policy decides what to do.** `autoSync` finds that this revision was already synced successfully. With `selfHeal` off it logs `Skipping auto-sync: most recent sync already to <revision>` and stops: report-only. With `selfHeal` on it copies `SelfHealAttemptsCount` from the last operation, asks `selfHealRemainingBackoff` how long to wait, and either requeues the Application for exactly that long or increments the counter and lists every non-`Synced` resource in `op.Sync.Resources` ([[07 - Automated Sync, Self-Heal and Prune]]).
6. **The repair is a selective sync.** `SyncAppState` in `controller/sync.go` sees a non-empty resource list, so it skips hooks and does not record revision history. gitops-engine applies the listed resources.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A live edit is undone within seconds and the on-call engineer is surprised | Self-heal is on, and the incident procedure did not say so | Document the incident path: commit first, or a deny window with `manualSync` |
| Automation was turned off during an incident and new commits stopped deploying weeks ago | Disable-and-forget | Prefer a time-boxed deny window; alert on `argocd_app_info{autosync_enabled="false"}` for apps that should be automated |
| One Application syncs every few minutes forever with no new commits | Self-heal fighting another writer (HPA, operator, webhook) at the back-off cap | Name the field's owner; remove it from Git or ignore it with `RespectIgnoreDifferences=true` |
| App `Synced`, but the running pods differ from what was reviewed | A mutable tag was re-pushed; the manifest never changed | Deploy by digest; see [[06 - Environments and Promotion Models]] |
| A hand-made Deployment runs in a managed namespace and Argo CD shows nothing | It is not managed, and orphan monitoring is off | Enable `orphanedResources` for well-scoped projects; delete or adopt |
| A field added by hand is never reverted | Git does not declare it, so the diff does not see it | Declare the field in Git if it matters |
| A live change survived for days, then vanished after an unrelated commit | Report-only policy; the next full sync re-applied all resources | Adopt live changes into Git promptly; do not rely on them persisting |
| Self-heal recreated a deleted PVC, and the data is gone | Self-heal restores objects, not data | Back up data; protect stateful resources with `Prune=false` or `Delete=false` ([[05 - Sync Options]]) |
| Drift of an Application is never reported | `skip-reconcile` (Alpha) is set on it, or its resources are in `resource.exclusions` | Remove the annotation or exclusion; do not use either as a pause button |

## Debugging

- **Is it out of sync, and which resources?** `argocd app get checkout` lists every resource with its sync status. `kubectl -n argocd get application checkout -o jsonpath='{.status.sync.status}'` gives the app-level answer.
- **What exactly differs?** `argocd app diff checkout` prints the difference between Git and live; it exits 1 when there is a difference and 0 when there is none ([[02 - How Diffing Works]]). The UI's Diff tab shows the same two documents.
- **Who changed it, and when?** `kubectl -n checkout get deployment checkout -o yaml --show-managed-fields` shows, for each field, the manager that last set it, whether it was an `Apply` or an `Update`, and a timestamp. For the person behind the manager, use the Kubernetes audit log, if your cluster has one enabled.
- **Did self-heal act?** Controller logs show `Initiated automated sync to '<revision>'`; a self-heal operation has a non-empty `status.operationState.operation.sync.resources` list and an `autoHealAttemptsCount`. `Skipping auto-sync: already attempted sync to ... (retrying in ...)` means the back-off is waiting. Events with reason `OperationStarted` on the Application record each automated sync.
- **Why did self-heal not act?** `Skipping auto-sync: most recent sync already to ...` means `selfHeal` is off. `Sync prevented by sync window` means a window denies it. The full list of reasons is in [[07 - Automated Sync, Self-Heal and Prune]].
- **Alert on drift.** `argocd_app_info{sync_status="OutOfSync"}` for longer than your tolerance (for example 15 minutes) catches report-only drift nobody acted on. A steadily rising `argocd_app_sync_total` for one Application with no new commits is the signature of a self-heal fight. `argocd_app_orphaned_resources_count` above zero flags hand-made resources. The shipped notifications catalog at v3.6.3 has no out-of-sync trigger (its triggers are `on-created`, `on-deleted`, `on-deployed`, `on-health-degraded`, `on-sync-failed`, `on-sync-running`, `on-sync-status-unknown` and `on-sync-succeeded`), so a chat alert for drift needs a custom trigger ([[01 - Notifications]]).

## When to use each drift policy

| Situation | Policy | Why |
|---|---|---|
| Development, preview and test environments | Revert | Drift is noise; fast convergence wins |
| Production where Git is the only change path | Revert, with alerts on fights and orphans | Drift is a defect; repair it and know it happened |
| Production where operators sometimes act live | Report, with an alert on long-lived `OutOfSync` | Humans stay in control during incidents, then adopt or revert |
| Fields written by autoscalers, operators or webhooks | Delegate | A second owner is legitimate; fighting it is a bug |
| Regulated environments that need evidence of every change | Revert plus audit logging and alerting | Self-heal limits exposure, the audit log and alerts provide the evidence it overwrites |
| A live hotfix that proved correct | Adopt | Git must describe what runs, or the next sync undoes the fix |
| Data, external systems, secrets in an external store | Outside GitOps drift control | Use backups, the external system's own tooling, or an operator that reconciles it |

## Sources

- OpenGitOps, GitOps Glossary v1.0.0 (Drift, Reconciliation, Feedback): https://github.com/open-gitops/documents/blob/v1.0.0/GLOSSARY.md (read 2026-11-30)
- OpenGitOps, GitOps Principles v1.0.0: https://github.com/open-gitops/documents/blob/v1.0.0/PRINCIPLES.md (read 2026-11-30)
- Kubernetes documentation, Server-Side Apply (Field management, Field managers, Conflicts): https://kubernetes.io/docs/reference/using-api/server-side-apply/ (source fetched from kubernetes/website `main`, read 2026-11-30)
- Kubernetes documentation, Auditing: https://kubernetes.io/docs/tasks/debug/debug-cluster/audit/ (source fetched from kubernetes/website `main`, read 2026-11-30)
- `argo-cd` `docs/index.md` at v3.6.3 (feature list)
- `argo-cd` `docs/user-guide/auto_sync.md` at v3.6.3
- `argo-cd` `docs/user-guide/orphaned-resources.md` at v3.6.3
- `argo-cd` `docs/user-guide/diffing.md` and `docs/user-guide/sync-options.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (skip-reconcile is Alpha)
- `argo-cd` `controller/cache/cache.go` at v3.6.3: `handleResourceUpdated`, `appsToNotify`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `handleObjectUpdated`, `getResourceTree`, `processAppRefreshQueueItem`, `autoSync`, `selfHealRemainingBackoff`
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`
- `argo-cd` `gitops-engine/pkg/sync/sync_context.go` at v3.6.3: `applyOutOfSyncOnly`, `filterOutOfSyncTasks`
- `argo-cd` `controller/metrics/metrics.go` at v3.6.3: `argocd_app_info`, `argocd_app_sync_total`, `argocd_app_orphaned_resources_count`
- `argo-cd` `cmd/util/app.go` at v3.6.3: `--sync-policy none`
- `argo-cd` `notifications_catalog/triggers/` at v3.6.3 (list of shipped triggers)
- `argo-cd` `manifests/crds/appproject-crd.yaml` at v3.6.3: `orphanedResources`

## Key takeaways

- Drift is actual state moving away from an unchanged desired state. An intended change moves the desired state. Argo CD reports both as `OutOfSync`, but they need different responses.
- An agent sees only what it compares: managed resources, declared fields, fields not ignored. Unmanaged resources, undeclared fields, ignored fields, data and mutable artifacts are blind spots.
- Live drift is detected within seconds through watches; the 120 to 300 second Git cadence governs desired-state changes, not drift.
- The four responses are revert, report, delegate and adopt. Choose per field by naming its single owner.
- Self-heal re-applies only the drifted resources, without hooks or history, and backs off from immediate to a 300-second cap. It limits drift; it does not settle ownership fights, restore data or replace audit logs.
- Without self-heal, drift lasts until the next full sync overwrites it. Adopt live changes you want to keep.
- Decide the incident procedure in advance. Time-boxed sync windows beat switching automation off and forgetting; skip-reconcile is never a pause button.

## Common misconceptions

- **"Self-heal means nothing can drift."** It reverts declared fields of managed resources. Hand-made resources, added fields and ignored fields drift freely.
- **"Argo CD needs to poll Git faster to catch drift sooner."** Drift is seen through cluster watches within seconds; Git polling is about new commits.
- **"Without self-heal, live changes are safe."** The next full sync, triggered by any commit for the application, re-applies every resource and overwrites them.
- **"The back-off solves fights with the HPA."** It slows the fight to one sync every five minutes. Only removing or ignoring the contested field ends it.
- **"Synced means the cluster runs what we reviewed."** Not if the manifest names a mutable tag that was re-pushed.
- **"Self-heal is our intrusion response."** It erases the evidence as it repairs. Alert on drift and keep audit logs.

## Self-check questions

1. Give the OpenGitOps definition of drift and the two causes of divergence. Which of them does Argo CD's `OutOfSync` status distinguish?
2. Someone adds an `env` entry by hand to a container whose `env` list is not in Git at all. Then they change the image, which Git declares. Which change does Argo CD detect, and why?
3. A team sets the Git refresh interval to 30 seconds "so self-heal works faster". What does this change about drift detection?
4. An HPA and Git both set `replicas`, with self-heal on. Describe what happens over the first ten minutes and the correct fix.
5. Without self-heal, Ravi's live change to an environment variable disappears two days later. Nobody touched the Application. What happened?
6. Why is skip-reconcile the wrong way to pause self-heal during an incident, and what is a better one?
7. Name three kinds of drift that no amount of Argo CD configuration can detect.

> [!success]- Answers
> 1. "When a system's actual state has moved or is in the process of moving away from the desired state". Divergence comes from unintended drift of actual state, or from an intentional change to the desired state. `OutOfSync` does not distinguish them; you tell them apart by asking whether the revision changed since the last successful sync.
> 2. Only the image change. The diff asks whether applying Git would change the live object. Git does not mention the added `env` entry, so an apply would leave it and it is not a difference. The image is declared, so the changed value is a difference.
> 3. Nothing useful for drift. Live changes are detected through the cluster cache's watches and compared against the already-resolved revision within seconds. The Git interval only affects how fast new commits are seen, and a shorter one costs repo-server and Git load.
> 4. Each scale event makes the Deployment `OutOfSync`; self-heal resets `replicas` to Git's value, the HPA changes it again, and so on. Repeated self-heals back off: immediately, then after 2, 6, 18, 54 and 162 seconds, then every 300 seconds. The fight never ends. The fix is to give `replicas` one owner: remove it from Git, or ignore it with `ignoreDifferences` and `RespectIgnoreDifferences=true`.
> 5. A commit for that application triggered a full automated sync, which applies every resource (not only out-of-sync ones, unless `ApplyOutOfSyncOnly=true`), so Git's value was re-applied. Adopt live changes into Git if they must survive.
> 6. Skip-reconcile (Alpha) stops all processing, including status, health and drift detection, so the application drops out of every safety net and is easy to forget. A deny sync window with `manualSync: true` blocks automated syncs, self-heal included, ends on schedule, and leaves detection running.
> 7. Any three of: data in volumes and databases; resources outside the Kubernetes API (cloud resources, DNS, external secret stores); a mutable image tag re-pushed in the registry; and, without orphan monitoring, resources nobody manages. Fields Git does not declare are also invisible, but that one is fixed by declaring them.

## Exercises

1. Write a drift policy table, like the one in the example, for an application you know. For each field or object, name its owner and its policy. Mark every field where today two writers both believe they own it.
2. Read `handleObjectUpdated` in `controller/appcontroller.go` at v3.6.3. Explain why it skips the case where the changed object is the Application itself, and what would happen without that check.
3. Read the "Field management" section of the Kubernetes server-side apply page. Predict what `metadata.managedFields` of a Deployment shows after Argo CD syncs it and then an HPA changes `replicas`. Then, if you have a test cluster, check your prediction with `--show-managed-fields`.
4. Design an incident procedure for a team that runs production with self-heal on. Specify how a live change is made, how long it may last, who closes it, and which alert catches it if nobody does.
5. List every `ignoreDifferences` rule and `resource.exclusions` entry in an Argo CD instance you know. For each, write down which drift it makes invisible and whether that is intended.

## What changed in your mental model?

Before: drift is when someone edits the cluster, and self-heal fixes it. After: drift is any movement of actual state away from an unchanged desired state, and an agent can only see the part of it that falls inside its comparison: managed resources, declared fields, fields not ignored. Responding to drift is a policy choice per field, decided by naming the field's single owner: revert what Git owns, delegate what another controller owns, report what humans may touch, and adopt what turns out to be right. Self-heal is the revert policy with feedback built in, not a guarantee that nothing drifts.

## Can you explain this to a teammate?

A teammate says: "Self-heal keeps undoing my emergency fixes, so I am turning it off for prod." In two minutes, explain what they lose (drift repair, and soon nobody notices drift), what they keep (new commits still deploy, live changes still get overwritten by the next commit), and the alternative: a time-boxed deny window during incidents and a rule that every live change ends as a commit or a revert.

## Red-team this design

> To stop self-heal from fighting the cluster, the platform team adds an `ignoreDifferences` rule for every field that has ever shown up in a diff, across all Deployments, using `jqPathExpressions: [".spec"]`. Production runs without self-heal "so on-call can hotfix". Nobody is alerted on `OutOfSync`. Images are deployed as `registry.example.com/checkout:prod`, re-tagged by CI on each release. Debug tools are installed in `prod` with `kubectl apply` from laptops and "cleaned up later". During incidents, engineers set `argocd.argoproj.io/skip-reconcile: "true"` on the Application.

What can go wrong?

> [!success]- Discussion
> - **Ignoring all of `.spec`:** every Deployment change is invisible, including image swaps by an attacker. Drift detection is effectively off for the workloads that matter. Ignore only fields with a named second owner.
> - **No self-heal and no alerting:** report-only without anyone reading the report. Drift accumulates, and the next commit silently overwrites hotfixes that were never adopted.
> - **Mutable `:prod` tag:** a release changes what runs without any change to the manifest, so Argo CD stays `Synced` while behaviour changes, and rollback by Git revert does nothing. Deploy by digest.
> - **Laptop `kubectl apply` of debug tools:** unmanaged resources, invisible without orphan monitoring, and laptops with prod write access are a push path ([[03 - Push vs Pull Delivery]]).
> - **skip-reconcile as a pause:** Alpha, and it stops status, health and drift detection for the application. Forgetting to remove it leaves the app unmanaged indefinitely. Use a deny sync window with `manualSync` instead.
> - **Better design:** self-heal on in prod with a small set of delegated fields, an incident procedure using time-boxed windows, alerts on long-lived `OutOfSync`, on sync fights and on orphans, digests for images, and no human write access to prod outside break-glass.

## Common interview and system-design question

*"How do you handle configuration drift in a GitOps platform?"* A strong answer starts by defining drift against an unchanged desired state and separating it from intended changes. It explains detection (watches for live changes, periodic checks as the safety net) and its limits: only managed resources and declared, non-ignored fields are compared, so orphan monitoring and immutable artifacts matter. It names the four responses and picks per field by ownership, giving `replicas` under an autoscaler as the delegate example. It describes self-heal with its feedback (back-off, one attempt per failed revision, selective repairs without hooks) and its limits (no data, no referee, overwrites evidence). Strong candidates add an incident procedure that avoids disabling automation, and alerts on long-lived `OutOfSync`, on repeated syncs without commits, and on orphans.

## What to build next

Do exercise 1 for a real application: the drift policy table is the most useful single artifact this chapter can produce. Then read [[08 - The GitOps Tool Landscape]], which places Argo CD among the other tools that implement these ideas, before the Argo CD part goes into the mechanics.

**Next:** [[08 - The GitOps Tool Landscape]]
