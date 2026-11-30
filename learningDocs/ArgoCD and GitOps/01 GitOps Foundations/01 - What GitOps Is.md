#argocd #gitops #sync

# What GitOps is

> [!abstract] What you will learn
> - The four OpenGitOps principles, word for word from the v1.0.0 release, and what each one rules in and rules out.
> - The glossary terms the principles depend on: desired state, declarative description, state store, reconciliation, drift, feedback and "continuous".
> - Why "CI runs `kubectl apply` from a Git repository" is not GitOps, and how to tell a real GitOps setup from one that only stores YAML in Git.
> - Where the GitOps boundary stops: persistent data, secrets, and the Argo CD `Application` objects themselves.
> - How each principle maps onto a concrete Argo CD mechanism, traced through the source at v3.6.3.
> - The escape hatches Argo CD offers that step outside the principles, and how to switch them off.

## The problem

Asha's team runs a payment service on three clusters. Deployments happen from a CI job that holds a cluster-admin kubeconfig and runs `kubectl apply -f k8s/` after every merge. Ravi, the platform admin, sometimes hot-fixes production with `kubectl edit` during incidents. Six months in, nobody can say with confidence what is running in `prod`: the YAML in the repository says one thing, the cluster says another, and the CI log for the last apply expired two weeks ago. When `prod` has to be rebuilt after a failed upgrade, the team discovers that three ConfigMaps and a NetworkPolicy existed only in the cluster.

Everyone on the team would say they "do GitOps", because the manifests live in Git. The word has been stretched to cover almost any workflow that touches a repository. To reason about Argo CD precisely, you need a definition that is precise enough to fail: one that tells you which of the team's habits break it and what the consequence is. The OpenGitOps project provides that definition.

## Where the definition comes from

OpenGitOps describes itself as "a CNCF Sandbox project for lasting programs, documents and code from the GitOps Working Group" (the CNCF, or Cloud Native Computing Foundation, is the Linux Foundation body that hosts Kubernetes and Argo). The working group, it says, "is a WG under the CNCF App Delivery TAG, with a focus to clearly define a vendor-neutral, principle-led meaning of GitOps" ([open-gitops/documents README](https://github.com/open-gitops/documents/blob/v1.0.0/README.md)). Its principles and glossary are versioned and released together. This book quotes release v1.0.0, the latest full release in that repository when it was read on 2026-11-30; the v1.0.0 tag points at a commit dated 8 October 2021.

The principles open with this framing (from `PRINCIPLES.md` at v1.0.0):

> GitOps is a set of principles for operating and managing software systems. These principles are derived from modern software operations, but are also rooted in pre-existing and widely adopted best practices.

Notice what is missing. The principles do not mention Kubernetes, pull requests, Argo CD or Flux. GitOps is defined by properties of the system, not by a tool.

## The four principles

The principles apply to the desired state of a system: "The desired state of a GitOps managed system must be:"

```mermaid
flowchart LR
    D["1. Declarative<br/>what, not how"] --> V["2. Versioned and Immutable<br/>stored with full history"]
    V --> P["3. Pulled Automatically<br/>agents fetch it"]
    P --> C["4. Continuously Reconciled<br/>agents observe and apply"]
    C -.->|"feedback: drift, failures"| C
```

### 1. Declarative

> A system managed by GitOps must have its desired state expressed declaratively.

The glossary defines a declarative description as "A configuration that describes the desired operating state of a system without specifying procedures for how that state will be achieved. This separates configuration (the desired state) from the implementation (commands, API calls, scripts etc.) used to achieve that state."

A Kubernetes Deployment manifest with `replicas: 3` is declarative: it states the end result. A shell script that runs `kubectl scale deployment web --replicas=3` is procedural: it states an action. The difference matters because only a description of the end state can be compared with reality. You cannot diff a script against a cluster.

The glossary's definition of desired state sets the bar for "complete": "The aggregate of all configuration data that is sufficient to recreate the system so that instances of the system are behaviourally indistinguishable." The same entry draws the boundary: "This configuration data generally does not include persistent application data, eg. database contents, though often does include credentials for accessing that data, or configuration for data recovery tools running on that system."

So the test for principle 1 is practical: if you deleted the cluster and pointed a fresh one at your declarations, would you get a system that behaves the same? Asha's team fails it: the three ConfigMaps and the NetworkPolicy that existed only in the cluster were part of the desired state but were never declared.

### 2. Versioned and Immutable

> Desired state is stored in a way that enforces immutability, versioning and retains a complete version history.

The glossary calls the place where desired state lives the state store: "A system for storing immutable versions of desired state declarations. This state store should provide access control and auditing on the changes to the Desired State. Git, from which GitOps derives its name, is the canonical example used as this state store but any other system that meets these criteria may be used."

Git fits because it is "a content-addressable filesystem" ([Pro Git, Git Objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)): every object, including every commit, is named by a SHA-1 hash of its content. A commit ID therefore names one exact version of the whole tree, and the history of commits is the version history. But Git only gives you immutable *versions*; a branch name is a movable pointer, and a force-push can rewrite what a branch points to. The glossary anticipates this: "In all cases, these state stores must be properly configured and precautions must be taken to comply with requirements set out in the GitOps Principles." In practice that means protected branches, no force-pushes on the branches agents track, and review rules. [[04 - Git as the Source of Truth]] covers this in depth.

Note "any other system that meets these criteria may be used". An OCI registry (a container registry that also stores other artifacts under immutable digests) can be a state store, which is why Argo CD can deploy from OCI artifacts ([[05 - OCI Sources]]).

### 3. Pulled Automatically

> Software agents automatically pull the desired state declarations from the source.

A software agent is a program running continuously on behalf of the system, such as the Argo CD application controller. The principle says the agent fetches the desired state. It does not say who triggers deployment or which way network connections go. Those details are the subject of [[03 - Push vs Pull Delivery]].

The v1.0.0 glossary does not explain why "pull" matters. The `main` branch of the same repository, read on 2026-11-30, adds a "Pull" entry that is not yet part of any release:

> Principle 3 (Pulled Automatically) specifies the desired state must be "pulled" rather than "pushed", primarily because the software agents must be able to access the desired state from the state store at _any_ time, not only when there is an intentional change in the state store triggering a push event.

In other words, pull is what makes principle 4 possible: an agent that can read the desired state whenever it wants can compare it with reality whenever it wants.

### 4. Continuously Reconciled

> Software agents continuously observe actual system state and attempt to apply the desired state.

Three glossary entries define the words. "Continuous" "is intended to match the industry standard term: reconciliation continues to happen, not that it must be instantaneous." Reconciliation is "The process of ensuring the actual state of a system matches its desired state." Drift is "When a system's actual state has moved or is in the process of moving away from the desired state".

The reconciliation entry then states the key difference from classic pipelines:

> Contrary to traditional CI/CD where automation is generally driven by pre-set triggers, in GitOps reconciliation is triggered whenever there is a divergence. Divergence could be due to the actual state unintentionally drifting from the desired state declarations, or a new desired state declaration version having been changed intentionally.

A CI pipeline acts when someone merges. A GitOps agent acts when the system differs from its declaration, whatever the cause: a merge, Ravi's `kubectl edit`, a deleted pod, or a node that took a resource with it. The glossary entry ends: "Actions are taken based on policies around feedback from the system and previous reconciliation attempts, in order to reduce deviation over time." Feedback is defined in control-theory terms: "feedback represents how previous attempts to apply a desired state have affected the actual state. For example if the desired state requires more resources than exist in a system, the software agent may make attempts to add resources, to automatically rollback to a previous version, or to send alerts to human operators."

[[02 - Desired State and Reconciliation Loops]] explains how such loops are built, and [[07 - Drift and Self-Healing]] what to do with drift once you detect it.

## What the "system" includes

The glossary's software system entry is easy to skip and important to read. A system managed by GitOps includes "One or more runtime environments consisting of resources under management", "The management agents within each runtime" and "Policies for controlling access and management of repositories, deployments, runtimes".

The agents and the access policies are part of the system. If Argo CD's own configuration, its projects and its RBAC (role-based access control, the rules for who may do what) are set by hand in the UI, then part of your GitOps system is not declarative, not versioned and not reconciled. [[01 - Declarative Setup and Self-Management]] shows how to bring Argo CD under its own management.

## What GitOps is not

The principles are a checklist. Each common setup below fails at least one of them.

| Setup | Declarative | Versioned and immutable | Pulled automatically | Continuously reconciled | Verdict |
|---|---|---|---|---|---|
| Engineers run `kubectl apply` from laptops | Yes (if they apply files) | Only if the files they apply are committed | No | No | Not GitOps |
| CI runs `kubectl apply -f k8s/` after merge | Yes | Yes | No: CI pushes on a trigger | No: nothing acts on drift between merges | Not GitOps; "CI-driven deployment" |
| CI runs a deploy script with `helm upgrade --set image.tag=$SHA` | Partly: the final values exist only in the CI run | No: the effective state is not stored | No | No | Not GitOps |
| Argo CD with automated sync, pointed at a protected branch | Yes | Yes | Yes | Yes | GitOps |
| Argo CD with manual sync only | Yes | Yes | Yes | Observes and reports drift, but applies only when a person clicks | Partial: principle 4 says agents "attempt to apply" |
| Argo CD, but `Application` objects created by hand in the UI | Workloads yes, Applications no | Workloads yes, Applications no | Yes for workloads | Yes for workloads | GitOps one level down only |

The second row is the most common confusion. Storing YAML in Git and applying it from CI satisfies principles 1 and 2, but the cluster is only ever corrected at merge time. Between merges, drift goes unnoticed. CI-driven deployment is a reasonable design; it is just a different one, with different trade-offs ([[03 - Push vs Pull Delivery]]).

The manual-sync row is a judgement call the principles leave to you. Argo CD keeps observing and keeps reporting `OutOfSync`, so drift is visible, but nothing applies the desired state until a person acts.

## How Argo CD maps onto the principles

The Argo CD documentation describes the tool in these terms: "Argo CD follows the **GitOps** pattern of using Git repositories as the source of truth for defining the desired application state", and "Argo CD is implemented as a Kubernetes controller which continuously monitors running applications and compares the current, live state against the desired target state (as specified in the Git repo)" (`docs/index.md` at v3.6.3).

```mermaid
flowchart LR
    subgraph Store["State store"]
        G["Git repository<br/>protected branch"]
    end
    subgraph Argo["Argo CD"]
        RS["repo-server<br/>fetches and renders"]
        AC["application controller<br/>compares and syncs"]
        APP["Application resource<br/>points at the desired state"]
    end
    subgraph Cluster["Destination cluster"]
        LIVE["Live resources"]
    end
    APP --> AC
    AC -->|"generate manifests at a revision"| RS
    RS -->|"git fetch at a commit SHA"| G
    AC -->|"watch"| LIVE
    AC -->|"apply when OutOfSync"| LIVE
    AC -->|"status: sync, health, history"| APP
```

| Principle | Argo CD mechanism | Where to read more |
|---|---|---|
| Declarative | Plain YAML, Kustomize, Helm, Jsonnet or a plugin in a repository; the `Application` resource names the source, path and destination | [[02 - The Application Resource End to End]] |
| Versioned and immutable | A branch or tag in `targetRevision` is resolved to a commit SHA before manifests are generated; the SHA is recorded in `status.sync.revision` and in `status.history` | [[04 - Git as the Source of Truth]] |
| Pulled automatically | The repo-server fetches the repository; the controller asks it for manifests on every refresh | [[04 - The Repo Server]] |
| Continuously reconciled | The application controller refreshes each Application periodically and on cluster events, computes the diff, and with automated sync applies it | [[05 - The Application Controller]], [[07 - Automated Sync, Self-Heal and Prune]] |

### Where Argo CD lets you step outside the principles

Argo CD is a practical tool and offers escape hatches. Know them, because each one quietly breaks a principle.

- **Local sync.** `argocd app sync APPNAME --local /path/to/dir/` applies manifests from your machine instead of Git. The docs say plainly: "Since this is an anti-pattern of the GitOps paradigm, this should only be done for development purposes. A user with an `override` permission is required to upload manifests locally (typically an admin)" (`docs/user-guide/application_sources.md` at v3.6.3). The API server enforces both conditions: it requires the `override` RBAC action and refuses local sync on an Application with automated sync unless it is a dry run.
- **Manual sync and parameter overrides.** A sync started from the UI or CLI still deploys what is in Git, but changing an Application's parameters with `argocd app set` edits the resource in the cluster, not in Git, unless the Application itself is managed from Git.
- **Hand-made Applications.** An Application created in the UI lives only in the cluster's etcd. Manage Applications from Git with app of apps or ApplicationSets ([[02 - App of Apps and Cluster Bootstrapping]]).
- **Automated sync without self-heal.** Argo CD then applies new Git revisions but does not undo live edits to an already-synced revision ([[07 - Automated Sync, Self-Heal and Prune]]).

## Example

The repository `https://git.example.com/platform/guestbook-config.git` holds the desired state of a guestbook service for `prod`. Its `envs/prod/deployment.yaml` is an ordinary Kubernetes manifest:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook
  labels:
    app.kubernetes.io/name: guestbook
spec:
  replicas: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: guestbook
  template:
    metadata:
      labels:
        app.kubernetes.io/name: guestbook
    spec:
      containers:
        - name: guestbook
          image: registry.example.com/guestbook:1.4.2
          ports:
            - containerPort: 8080
```

Ravi keeps the Application that points at it in a second repository, `platform/argocd-apps`, which an app-of-apps Application syncs. That puts the Application itself under GitOps too:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-prod
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://git.example.com/platform/guestbook-config.git
    targetRevision: main
    path: envs/prod
  destination:
    name: prod
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
  revisionHistoryLimit: 10
```

Read it against the principles:

- **Declarative:** both files describe end state. Nothing says "scale" or "roll out".
- **Versioned and immutable:** `targetRevision: main` is a moving branch, but Argo CD resolves it to a commit SHA on every refresh and records which SHA it compared and deployed. `main` must be protected so that the history behind those SHAs cannot be rewritten.
- **Pulled automatically:** no CI job holds credentials to `prod`. Argo CD fetches `guestbook-config` itself.
- **Continuously reconciled:** `automated` applies every new commit that changes the rendered manifests; `selfHeal: true` also re-applies when someone edits the live Deployment; `prune: true` deletes resources that were removed from Git.

If Ravi now runs `kubectl scale deployment guestbook --replicas=5 -n guestbook` during an incident, Argo CD sees the live Deployment change, marks the Application `OutOfSync`, and self-heal puts `replicas` back to 3. If 5 replicas is really what `prod` needs, the fix is a commit.

> [!info] Built from the Application CRD schema at v3.6.3 (`manifests/crds/application-crd.yaml`, validated by this book's checker), `docs/user-guide/auto_sync.md` and `docs/user-guide/sync-options.md` at v3.6.3. The Deployment is a plain `apps/v1` manifest. The cluster name `prod` assumes a cluster registered with that name ([[01 - Cluster Management and Credentials]]).

## Under the hood

This walkthrough follows one refresh of `guestbook-prod` through the argo-cd source at v3.6.3, showing where each principle lives. Later chapters go deeper into each step.

**1. The Application is the agent's pointer to the desired state.** `pkg/apis/application/v1alpha1/types.go`, `ApplicationSpec`: `Source` ("a reference to the location of the application's manifests or chart"), `Destination` ("a reference to the target Kubernetes server and namespace"), `SyncPolicy` ("controls when and how a sync will be performed") and `RevisionHistoryLimit`, which defaults to 10 (`RevisionHistoryLimit = 10` in `pkg/apis/application/v1alpha1/application_defaults.go`).

**2. The controller wakes up periodically (principle 4, "continuously").** `controller/appcontroller.go`, `newApplicationInformerAndLister`, builds a client-go shared informer (a local, watch-fed cache of Application objects) whose resync period is the controller's refresh timeout. The default is 120 seconds (`defaultAppResyncPeriod = 120` in `cmd/argocd-application-controller/commands/argocd_application_controller.go`), set from `timeout.reconciliation` in `argocd-cm`. On each resync, `applicationEventHandlerFuncs` sees an update where the old and new resource versions are equal and adds a random delay of up to the jitter (default 60 seconds, `defaultAppResyncPeriodJitter = 60`) before queueing a refresh. The worker then calls `needRefreshAppStatus`, which refreshes only if something changed or the last comparison has expired:

```go
softExpired = statusRefreshTimeout > 0 && status.Expired(statusRefreshTimeout)
hardExpired = statusHardRefreshTimeout > 0 && status.Expired(statusHardRefreshTimeout)
```

(`comparisonExpiry`; `ApplicationStatus.Expired` compares `status.reconciledAt` plus the timeout with the current time.) This is why the docs describe polling as "every 3 minutes": "120 seconds + up to 60 seconds of jitter" (`docs/faq.md`). [[12 - Reconciliation Timing and Webhooks]] covers the exact timing.

**3. The controller asks for the desired state (principle 3).** `processAppRefreshQueueItem` calls `appStateManager.CompareAppState` (`controller/state.go`), which calls `GetRepoObjs`, which sends a manifest request to the repo-server over gRPC (a remote procedure call protocol).

**4. The repo-server resolves the branch to an immutable commit (principle 2).** `reposerver/repository/repository.go`, `GenerateManifest` calls `runRepoOperation`, which first calls `newClientResolveRevision`. That calls `LsRemote` on the Git client (`util/git/client.go`), whose comment says it "resolves the commit SHA of a specific branch, tag (with semantic versioning or not), or HEAD". From here on, everything is keyed by the SHA: the manifest cache lookup (`cacheFn(revision, ...)`) and the checkout. Two commits never share a cache entry, so the manifests Argo CD compares are exactly those of one version.

**5. Live state comes from a watch, not a poll.** `CompareAppState` reads live objects with `liveStateCache.GetManagedLiveObjs`. That cache is gitops-engine's cluster cache (`gitops-engine/pkg/cache`), whose package comment says it "uses Kubernetes watch API to maintain cache up to date" ([[06 - The Cluster Cache]]).

**6. Compare (the "observe" in principle 4).** `CompareAppState` pairs target and live objects with gitops-engine's `sync.Reconcile` (`gitops-engine/pkg/sync/reconcile.go`), diffs them with `argodiff.StateDiffs`, and sets the Application's sync status to `Synced` or `OutOfSync`. It also records the resolved SHA: "Update the initial revision to the resolved manifest SHA" (`syncStatus.Revision = manifestRevisions[0]`).

**7. Apply (the "attempt to apply" in principle 4).** Back in `processAppRefreshQueueItem`, if no sync window blocks it, the controller calls `autoSync`. It returns early unless automated sync is enabled and the app is `OutOfSync`, then writes a sync operation onto the Application with `argo.SetAppOperation`. The operation names the resolved revision, not the branch:

```go
Sync: &appv1.SyncOperation{
	Source:      source,
	Revision:    syncStatus.Revision,
```

A separate worker picks the operation up, and `SyncAppState` (`controller/sync.go`) hands it to gitops-engine's sync engine, which "Executes equivalent of `kubectl apply` for each specified resource" (`gitops-engine/pkg/sync/doc.go`).

**8. Record the version history (principle 2 again).** `SyncAppState` calls `persistRevisionHistory` (`controller/state.go`) only when `!syncOp.DryRun && len(syncOp.Resources) == 0 && state.Phase.Successful()`: a successful, real sync of the whole application. It appends a `RevisionHistory` entry (revision, source, when the deploy started and finished, who initiated it) to `status.history` and truncates the list to `spec.revisionHistoryLimit`. This is what `argocd app history` lists and `argocd app rollback` uses. A consequence worth knowing: a sync limited to selected resources is not recorded, and self-heal syncs are limited to the out-of-sync resources (`autoSync` fills `op.Sync.Resources` on that path), so self-heal corrections do not appear in `status.history`.

**9. The local-sync escape hatch is guarded on the server.** `server/application/application.go`, `(*Server).Sync`: when the request carries manifests, it enforces the `override` action and then:

```go
if a.Spec.SyncPolicy != nil && a.Spec.SyncPolicy.IsAutomatedSyncEnabled() && !syncReq.GetDryRun() {
	return nil, status.Error(codes.FailedPrecondition, "cannot use local sync when Automatic Sync Policy is enabled unless for dry run")
}
```

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A rebuilt cluster is missing objects that the old one had | Some desired state was never declared (created by hand or by a one-off script) | Treat "rebuild from Git" as a test; Argo CD's orphaned-resource monitoring in AppProjects can flag live objects in an Application's destination namespace that no Application manages ([[11 - Orphaned Resources, Finalizers and Application Deletion]]) |
| `status.history` shows a deploy nobody can find in Git | The branch was force-pushed, or the sync used `--local` manifests | Protect tracked branches; deny the `override` RBAC action to everyone except break-glass accounts |
| Live edits stay in place although automated sync is on | `selfHeal` is off, so automated sync only applies new revisions | Enable `selfHeal`, or accept and document that live edits persist |
| Applications drift from what Git says about them | Applications were created or edited in the UI or with `argocd app set` | Manage Applications from Git (app of apps or ApplicationSets) |
| CI keeps a cluster-admin kubeconfig "just for hotfixes" | A push path survives next to the pull path | Remove it; hotfixes go through a commit, with an emergency review path |
| Database restore needed after a cluster loss, and Git does not help | Persistent data is outside desired state by definition | Back up data separately; declare the backup tooling in Git |

## Debugging

Check the principles on a live system with read-only commands:

- `argocd app get guestbook-prod`: shows `Sync Status` with the compared revision and `Health Status`. `argocd app get guestbook-prod --refresh` forces a comparison now; `--hard-refresh` also invalidates the manifest cache ("Refresh application data as well as target manifests cache").
- `argocd app history guestbook-prod`: the deploy history from `status.history`; every row should be a commit SHA you can find in Git.
- `argocd app diff guestbook-prod`: the live-versus-Git diff. It exits non-zero when there is a diff (`--exit-code` defaults to true).
- `kubectl get application guestbook-prod -n argocd -o jsonpath='{.status.sync.revision}{"\n"}{.status.reconciledAt}{"\n"}'`: the SHA Argo CD last compared against, and when it last reconciled using the latest Git version.
- Controller logs: `Refreshing app status (<reason>), level (<n>)` says why a refresh happened (for example `comparison expired, requesting refresh`); `Initiated automated sync to '<sha>'` marks an automated apply; `Skipping auto-sync: most recent sync already to <sha>` means automated sync without self-heal is declining to re-apply.
- Metrics: `argocd_app_info` carries `sync_status`, `health_status` and `autosync_enabled` labels per Application; `argocd_app_sync_total` counts syncs by phase ([[03 - Argo CD Metrics and Alerting]]).

## When to use GitOps

| Situation | GitOps (pull, reconciled) | CI-driven push deployment |
|---|---|---|
| Many clusters or environments that must stay consistent | Strong fit: each declares its state, drift is visible | Every pipeline must reach every cluster |
| Strict audit and change review needed | Strong fit: every change is a reviewed commit | Possible, but the audit trail is split between Git and CI logs |
| Frequent manual hotfixes are part of the culture | Forces them through Git; self-heal fights them | Tolerates them, at the cost of drift |
| Imperative, ordered procedures (data migrations, one-off jobs) | Awkward; hooks and waves help ([[06 - Sync Phases, Waves and Hooks]]) | Natural fit |
| Targets that are not declarative APIs | Poor fit without a declarative wrapper | Natural fit |
| Air-gapped or edge clusters with intermittent connectivity | Good fit with a local agent ([[07 - The Argo CD Agent]]) | Needs a reachable cluster at deploy time |

## Sources

- OpenGitOps, GitOps Principles v1.0.0: https://github.com/open-gitops/documents/blob/v1.0.0/PRINCIPLES.md (cloned and read 2026-11-30)
- OpenGitOps, GitOps Glossary v1.0.0: https://github.com/open-gitops/documents/blob/v1.0.0/GLOSSARY.md (cloned and read 2026-11-30)
- OpenGitOps, README v1.0.0: https://github.com/open-gitops/documents/blob/v1.0.0/README.md (read 2026-11-30)
- OpenGitOps, GLOSSARY.md on `main` (unreleased "Pull" entry), commit 9752f1d: https://github.com/open-gitops/documents/blob/main/GLOSSARY.md (read 2026-11-30)
- Pro Git, 10.2 Git Internals - Git Objects: https://git-scm.com/book/en/v2/Git-Internals-Git-Objects (source read 2026-11-30)
- `argo-cd` `docs/index.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/index.md
- `argo-cd` `docs/faq.md` at v3.6.3 ("How often does Argo CD check for changes")
- `argo-cd` `docs/user-guide/application_sources.md` at v3.6.3 (local manifests)
- `argo-cd` `docs/user-guide/auto_sync.md` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSpec`, `ApplicationStatus.Expired`
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go` at v3.6.3: `RevisionHistoryLimit`
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3: `defaultAppResyncPeriod`, `defaultAppResyncPeriodJitter`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `newApplicationInformerAndLister`, `applicationEventHandlerFuncs`, `needRefreshAppStatus`, `comparisonExpiry`, `processAppRefreshQueueItem`, `autoSync`: https://github.com/argoproj/argo-cd/blob/v3.6.3/controller/appcontroller.go
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`, `GetRepoObjs`, `persistRevisionHistory`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `GenerateManifest`, `runRepoOperation`, `newClientResolveRevision`
- `argo-cd` `util/git/client.go` at v3.6.3: `LsRemote`
- `argo-cd` `server/application/application.go` at v3.6.3: `(*Server).Sync`
- `argo-cd` `gitops-engine/pkg/sync/doc.go`, `gitops-engine/pkg/sync/reconcile.go`, `gitops-engine/pkg/cache/doc.go` at v3.6.3

## Key takeaways

- GitOps is defined by four properties of the desired state: declarative, versioned and immutable, pulled automatically, continuously reconciled. Tools are not part of the definition.
- Desired state is everything needed to recreate a behaviourally identical system, excluding persistent data. "Rebuild from Git" is the practical test.
- Git provides immutable versions; protected branches and no force-pushes provide the immutability the principles demand of the store.
- Reconciliation is triggered by divergence, not by a pipeline event. That is the line between GitOps and CI-driven deployment.
- The agents and access policies are part of the GitOps system, so Argo CD's own configuration and Applications belong in Git too.
- In Argo CD: Applications point at the desired state, the repo-server resolves branches to SHAs and renders manifests, the controller compares on a timer and on cluster events, and automated sync with self-heal closes the loop.
- `--local` sync, UI-edited Applications and automated sync without self-heal each break a principle; know where they are allowed.

## Common misconceptions

- **"Our manifests are in Git, so we do GitOps."** Storage is principle 2 only. Without an agent that pulls and reconciles, drift between merges goes unnoticed.
- **"GitOps requires Kubernetes."** The principles never mention Kubernetes. Kubernetes is popular for GitOps because its API is already declarative and reconciled.
- **"GitOps requires Git."** The glossary allows "any other system that meets these criteria", such as an OCI registry.
- **"Continuous means instant."** The glossary says reconciliation "continues to happen, not that it must be instantaneous". Argo CD's default periodic check is about every two to three minutes.
- **"Automated sync means Argo CD fixes drift."** Only with `selfHeal: true`. Without it, automated sync applies new revisions and leaves live edits alone.
- **"GitOps puts everything in Git, including database contents."** Desired state explicitly excludes persistent application data.

## Self-check questions

1. Which two words in principle 4 distinguish GitOps from a CI pipeline that applies manifests after each merge?
2. Asha's `targetRevision` is `main`, a moving branch. How does Argo CD still satisfy "versioned and immutable" for what it deploys?
3. Why does the unreleased "Pull" glossary entry say pull is a prerequisite for continuous reconciliation?
4. An Argo CD installation has every workload in Git, but its AppProjects and RBAC were configured by hand in the UI. Which part of the glossary does this violate, and what is the practical risk?
5. What does Argo CD do with `argocd app sync guestbook-prod --local ./envs/prod` given the Application in the Example, and why?
6. Name two things that are part of desired state and one thing that is explicitly not.

> [!success]- Answers
> 1. "continuously observe" and "attempt to apply". A merge-triggered pipeline acts only on a trigger; a GitOps agent keeps observing and acts whenever actual state diverges, including drift between merges.
> 2. The repo-server resolves `main` to a commit SHA with `LsRemote` before generating manifests, keys its cache and checkout by that SHA, and the controller records it in `status.sync.revision`, in the sync operation and in `status.history`. Each deploy is tied to one immutable commit. The branch's history must still be protected against force-pushes.
> 3. Because the agent must be able to read the desired state at any time, not only when a change event arrives. Reading at any time is what lets it compare against actual state at any time and catch drift.
> 4. The software system entry, which includes "Policies for controlling access and management of repositories, deployments, runtimes" and "The management agents within each runtime". The risk: access policy changes are unreviewed and unversioned, and a rebuilt Argo CD would come up with different (or no) restrictions.
> 5. It refuses. The API server's `Sync` requires the `override` RBAC action for local manifests and returns `FailedPrecondition` ("cannot use local sync when Automatic Sync Policy is enabled unless for dry run") because the Application has automated sync. The CLI also checks this before calling the server.
> 6. Part of desired state: workload manifests, configuration, credentials for accessing data, configuration of data-recovery tools. Not part: persistent application data such as database contents.

## Exercises

1. Take one service you run today. Write down every object it needs in the cluster, then check which of them exist in Git. Each missing object is a principle 1 failure; estimate what a cluster rebuild would lose.
2. Read `needRefreshAppStatus` in `controller/appcontroller.go` at v3.6.3. List every reason string it can log and, for each, say which OpenGitOps idea (drift, intentional change, feedback) it corresponds to.
3. Read the v1.0.0 `GLOSSARY.md` entry for Feedback. Find one place in `autoSync` where Argo CD uses feedback from a previous attempt to change what it does next.
4. Design a branch-protection policy for a config repository that Argo CD tracks: who may merge, whether force-pushes are allowed, and how emergency hotfixes get in. Justify each rule against principle 2.
5. On your own cluster, if you have one: make a manual change to a resource managed by an Application with automated sync but without self-heal, and predict what `argocd app get` shows before you look.

## What changed in your mental model?

Before: GitOps meant "deploy from Git", and any pipeline that read a repository qualified. After: GitOps is four testable properties. The decisive one is continuous reconciliation driven by divergence rather than by events, and it only works because an agent can pull the desired state whenever it wants. Argo CD implements each property in a specific place: SHA resolution in the repo-server, periodic and event-driven comparison in the controller, and automated sync with self-heal to close the loop.

## Can you explain this to a teammate?

A teammate says: "We already do GitOps. Our GitHub Actions workflow runs `kubectl apply` on every merge to `main`." In two minutes, using the four principles, explain which two they meet, which two they do not, and one concrete incident their setup would not catch that Argo CD with self-heal would.

## Red-team this design

> The platform team announces "GitOps for everyone". Each team's CI pipeline renders Helm charts with `helm template --set image.tag=$GIT_SHA` and commits the output to a `rendered` branch with `git push --force`, so the branch always holds exactly one commit. Argo CD tracks `rendered` with automated sync, but `selfHeal` is off "to avoid fighting engineers during incidents". Argo CD Applications are created by each team in the UI. Every engineer has the `override` permission "in case Git is down". Database schemas are changed by engineers running SQL by hand.

What can go wrong?

> [!success]- Discussion
> - **Force-pushed single-commit branch:** violates "retains a complete version history". `status.history` will reference SHAs that no longer exist on any branch, so rollback and audit break, and anyone with push access can silently replace what is deployed.
> - **Rendered values only from CI:** the effective desired state is produced by a CI run; if the CI job is compromised it writes whatever it likes into the `rendered` branch. Keep the inputs (chart and values) in Git and let Argo CD render, or protect and review the rendered output ([[09 - The Source Hydrator]] is Argo CD's own take on this, Beta at v3.6.3).
> - **selfHeal off:** live edits persist indefinitely, so drift accumulates exactly as before GitOps, just with nicer tooling.
> - **Applications created in the UI:** the agents' own configuration is not declarative or versioned. Deleting or editing an Application is unreviewed.
> - **Everyone has `override`:** anyone can deploy local manifests that never existed in Git (when automated sync is off, or by turning it off first). Restrict `override` to a break-glass role and alert on `initiated sync locally` events.
> - **Hand-run SQL:** schema is part of what makes systems "behaviourally indistinguishable"; data is not. Schema migrations belong in versioned, declared tooling (for example a migration job run as a sync hook), even though the data itself stays outside Git.

## Common interview and system-design question

*"What is GitOps, and how is it different from CI/CD?"* A strong answer gives the four OpenGitOps principles and then explains the decisive difference: in GitOps an agent continuously compares actual state with versioned desired state and acts on divergence, while classic CD acts on pipeline triggers. Strong candidates point out that pull is what enables continuous reconciliation, that desired state excludes persistent data, that the agents and access policies are part of the managed system, and that the store must be configured to be immutable (protected branches). They can name concrete failure modes of push pipelines (credentials in CI, unnoticed drift) and of naive GitOps (force-pushed branches, UI-created Applications, self-heal off).

## What to build next

Read [[02 - Desired State and Reconciliation Loops]], which opens up principle 4: how a reconciliation loop is built, why Kubernetes insists on level-based logic, and how Argo CD's controller layers its own loop on top of Kubernetes' loops.

**Next:** [[02 - Desired State and Reconciliation Loops]]
