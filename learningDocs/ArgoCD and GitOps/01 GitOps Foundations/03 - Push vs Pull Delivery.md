#argocd #gitops #sync #multi-cluster

# Push vs pull delivery

> [!abstract] What you will learn
> - What "push" and "pull" delivery mean precisely, and the three separate questions hidden in the words: who reads the desired state, who triggers a change, and which way the network connection goes.
> - Why OpenGitOps requires the desired state to be pulled, and what pull buys you that push cannot.
> - How the two models compare on credentials, network exposure, drift detection, latency, failure behaviour and audit.
> - Why Argo CD's webhooks are pushed *notifications* that trigger a *pull*, and why their payloads are treated as untrusted.
> - Where Argo CD itself pushes: the hub-and-spoke model, where a central controller holds credentials for remote clusters, and how the Argo CD Agent reverses that connection.
> - How to split a delivery pipeline so CI pushes to Git and Argo CD pulls from it.

## The problem

Asha's pipeline builds an image, then runs `helm upgrade --install` against `staging` and, after a manual approval, against `prod`. To do that, the CI system stores a kubeconfig for each cluster with enough rights to create anything Helm charts contain: in practice, cluster-admin. Every repository that can trigger that pipeline, every CI plugin it loads, and everyone who can edit its configuration can, with a little effort, run arbitrary commands with those credentials. Meanwhile, the pipeline only knows about the clusters at the moment it runs. If someone changes `prod` an hour later, nothing notices until the next deploy overwrites it, or fails to.

The team hears that GitOps "uses pull instead of push" and that this fixes both problems. That is roughly right, but "pull" is used loosely. Argo CD, the best-known pull tool, also pushes in some configurations, and its webhooks look like push. To design delivery properly you need to separate the questions the words blur together.

## Three questions, not one

| Question | Push answer | Pull answer |
|---|---|---|
| Who reads the desired state from the store? | The pipeline reads it when it runs and sends the result to the cluster | An agent reads it from the store itself, whenever it decides to |
| What triggers a change? | An event: merge, tag, button | Divergence between desired and actual state, detected by the agent; events only make it look sooner |
| Which way does the network connection go? | From the pipeline into the cluster's API server | From the agent out to the store (and, for a remote agent, from the agent to the cluster it manages) |

The OpenGitOps principle is about the first question only: "Software agents automatically pull the desired state declarations from the source" (`PRINCIPLES.md`, v1.0.0). The unreleased "Pull" entry on the `main` branch of the same repository, read on 2026-11-30, explains why:

> Principle 3 (Pulled Automatically) specifies the desired state must be "pulled" rather than "pushed", primarily because the software agents must be able to access the desired state from the state store at _any_ time, not only when there is an intentional change in the state store triggering a push event.

> This is a prerequisite for reconciliation to happen continuously, as specified in principle 4 (Continuously Reconciled).

So the essential property of pull is not network direction. It is that the agent can read the desired state *at any time*, which is what lets it compare with reality at any time and act on drift ([[02 - Desired State and Reconciliation Loops]]). Network direction is a separate, important design choice with security consequences, discussed below.

## The push model

```mermaid
sequenceDiagram
    participant Dev as Asha
    participant Git as git.example.com
    participant CI as CI pipeline
    participant K as prod API server
    Dev->>Git: merge to main
    Git->>CI: trigger
    CI->>Git: checkout
    CI->>CI: render manifests (helm template, kustomize build)
    CI->>K: kubectl apply or helm upgrade (holds prod credentials)
    K-->>CI: result
    Note over CI,K: Nothing compares again until the next trigger
```

Properties:

- **Credentials live in CI.** The pipeline needs write access to every cluster it deploys to. CI systems run lots of third-party code (actions, plugins, build tools), so the cluster credentials share a trust boundary with all of it.
- **The cluster must accept inbound connections from CI.** The API server must be reachable from wherever the runners are.
- **Change is event-driven.** Between triggers nothing observes the cluster. Drift is invisible until the next run.
- **Feedback ends with the job.** The job knows whether `apply` succeeded and maybe whether a rollout finished. It does not keep watching.
- **It is simple and immediate.** Nothing extra runs in the cluster, deploys start the moment the pipeline does, and imperative steps (migrations, smoke tests) fit naturally into the same script.

## The pull model

```mermaid
sequenceDiagram
    participant Dev as Asha
    participant Git as git.example.com
    participant A as Agent (Argo CD)
    participant K as prod API server
    Dev->>Git: merge to main
    loop every refresh (and on cluster events)
        A->>Git: resolve branch to commit SHA, fetch if new
        A->>A: render manifests at that SHA
        A->>K: read live state (from a watch-fed cache)
        A->>A: diff
        alt OutOfSync and automated
            A->>K: apply
        end
    end
```

Properties:

- **Credentials to the cluster live with the agent.** When the agent runs inside the cluster it manages, it uses a service account there; nothing outside holds cluster-admin credentials. CI needs only write access to Git.
- **The agent needs outbound access to Git.** For an in-cluster agent, the cluster's API server does not need to be reachable from outside.
- **Change is divergence-driven.** The agent compares on a schedule and on cluster events, so it sees drift whatever caused it.
- **Feedback is continuous.** Sync and health status are recomputed on every refresh and exposed as status, metrics and notifications.
- **There is a delay.** Without webhooks, a new commit is noticed at the next periodic refresh: by default 120 seconds plus up to 60 seconds of jitter, so consecutive checks are 120 to 300 seconds apart, and periodic checks may see branch heads up to 3 minutes old because of the repo server's refs cache. The docs summarise this as "every 3 minutes" (`docs/faq.md` at v3.6.3); see [[12 - Reconciliation Timing and Webhooks]] for the exact mechanics.
- **Imperative steps need a declarative home.** Migrations and checks become hooks, waves or separate jobs ([[06 - Sync Phases, Waves and Hooks]]).

## Head to head

| Concern | Push (CI deploys) | Pull (agent reconciles) |
|---|---|---|
| Where cluster credentials live | CI system, for every cluster | Agent; in-cluster agents use a local service account |
| What an attacker gains by compromising CI | Direct write to clusters | Write to Git, which is reviewed, versioned and visible; still serious ([[03 - Supply Chain and Source Integrity]]) |
| Inbound network exposure of the cluster | API server reachable from CI runners | None needed for an in-cluster agent |
| Drift detection | None between runs | Continuous |
| Latency from merge to deploy | Immediate when the pipeline runs | Next refresh, or seconds with webhooks |
| Audit trail | Split between Git history and CI logs (which expire) | Git history plus the agent's sync history and events |
| Rollback | Re-run an old pipeline, if it still works | Revert the commit, or roll back to a recorded revision |
| Ordered imperative steps | Natural | Hooks and waves |
| Visibility into what is running | Ask the cluster | The agent shows desired, live and diff side by side |
| Disconnected or edge clusters | Must be reachable at deploy time | Local agent keeps reconciling from its last known state |

Neither column is free. Pull moves the crown jewels from CI to the agent: whoever controls Argo CD, or can write to the branches it tracks, controls the clusters. The win is that those writes are declarative, reviewed and versioned, and that the agent is a narrower, purpose-built system than a general CI runner.

## Webhooks: a push that triggers a pull

Argo CD can receive webhooks from Git providers and registries so it does not wait for the next periodic refresh. The docs: "Argo CD polls Git/OCI/Helm repositories every three minutes to detect changes to the manifests. To eliminate this delay from polling, the API server can be configured to receive webhook events" (`docs/operator-manual/webhook.md` at v3.6.3).

A webhook looks like push, but it does not carry desired state. The handler only works out which Applications might be affected and asks the controller to refresh them; the controller then pulls from Git exactly as it would on a timer. The docs draw the security conclusion explicitly:

> Configuring a webhook shared secret is optional, since Argo CD will still refresh applications related to the Git repository, even with unauthenticated webhook events. This is safe to do since the contents of webhook payloads are considered untrusted, and will only result in a refresh of the application (a process which already occurs at three-minute intervals). If Argo CD is publicly accessible, then configuring a webhook secret is recommended to prevent a DDoS attack.

A DDoS (distributed denial of service) attack floods a service with requests. The same page notes that `/api/webhook` "currently lacks rate limiting protection" and recommends limiting the payload size with `webhook.maxPayloadSizeMB` in `argocd-cm` (default 50 MB).

```mermaid
sequenceDiagram
    participant Git as Git provider
    participant API as argocd-server /api/webhook
    participant App as Application resource
    participant C as application controller
    participant RS as repo-server
    Git->>API: POST push event (repo URL, revision, changed files)
    API->>API: match Applications by repo URL, revision and refresh paths
    API->>App: patch annotation argocd.argoproj.io/refresh=normal
    App-->>C: informer update event
    C->>C: needRefreshAppStatus: "normal refresh requested"
    C->>RS: generate manifests (force revision resolution)
    RS->>Git: ls-remote, fetch the new commit
```

## Where Argo CD pushes: hub-and-spoke

"Pull" describes how Argo CD gets the desired state. How it reaches the cluster depends on where it runs.

- **Instance per cluster.** Argo CD runs inside each cluster and manages only `https://kubernetes.default.svc`, the in-cluster API address. Pull from Git, local apply. No external credentials to the cluster exist.
- **Hub-and-spoke.** One central Argo CD manages many clusters. The controller connects *out* to each remote cluster's API server with credentials stored as Secrets in its own namespace: "Cluster credentials are stored in secrets same as repositories or repository credentials. Each secret must have label `argocd.argoproj.io/secret-type: cluster`" (`docs/operator-manual/declarative-setup.md` at v3.6.3). For those remote clusters Argo CD pulls from Git but pushes to the cluster, much as CI would, with the same need for inbound API access and with the hub holding credentials to every spoke. What it keeps from the pull model is continuous reconciliation: it still watches every spoke and corrects drift.
- **Agent-based.** The Argo CD Agent (argoproj-labs/argocd-agent, v0.11.0, pre-1.0) reverses the connection. An agent on each workload cluster connects to a central "principal", and "The reconciliation will happen local to the workload clusters, as (at least) an Argo CD *application controller* will be running on each of them" (`docs/concepts/architecture.md` at v0.11.0). Its docs add that "the control plane cluster does not need to maintain credentials to any of the workload clusters anymore. Instead, the workload clusters will authenticate to the central control plane." Agents run in *managed* mode (configuration flows from the control plane to the workload cluster) or *autonomous* mode (from the workload cluster to the control plane) (`docs/concepts/agent-modes.md`).

```mermaid
flowchart LR
    subgraph Hub["Hub-and-spoke"]
        G1["Git"] -->|"pull"| H["Central Argo CD"]
        H -->|"push: kube API with stored credentials"| S1["staging API server"]
        H -->|"push: kube API with stored credentials"| S2["prod API server"]
    end
    subgraph Agent["Agent-based"]
        P["Principal on control plane"]
        A1["Agent + controller on staging"] -->|"outbound connection"| P
        A2["Agent + controller on prod"] -->|"outbound connection"| P
        G2["Git"] -->|"pull"| A1
        G2 -->|"pull"| A2
    end
```

The trade-offs between these topologies are the subject of [[03 - Hub-and-Spoke vs Instance per Cluster]] and [[07 - The Argo CD Agent]]. The agent docs also describe variants in which a workload cluster uses a repository server or Redis cache on the control plane, in which case Git is read centrally; the diagram shows the simplest case.

## Hybrid pipelines: CI pushes to Git, the agent pulls

In practice, almost every GitOps setup still has CI. The split that keeps the benefits of both is:

1. CI builds, tests and pushes an image to the registry.
2. CI (or a promotion tool) commits the new image reference to the configuration repository. That is a push, but to Git: reviewed, versioned, auditable.
3. Argo CD pulls the new commit and reconciles.
4. CI optionally waits for the result through the Argo CD API (`argocd app wait --health`), using a token scoped to read the one Application.

What CI should *not* do is hold cluster credentials or call `argocd app sync --local`, which deploys manifests that never reached Git ([[01 - What GitOps Is]]). Calling `argocd app sync` without `--local` is a push *trigger* for a pull: Argo CD still syncs from Git. Automated image promotion is covered in [[01 - Image Updater Architecture]] and [[04 - Promotion Pipelines]].

## Example

The same guestbook release, first as a push pipeline and then as a hybrid pipeline. Both CI scripts are plain shell so they are not tied to a CI product.

**Push: CI deploys directly.** The pipeline holds `KUBECONFIG_PROD`, a cluster-admin kubeconfig.

```bash
#!/usr/bin/env bash
# Push model: CI holds cluster credentials and applies directly. Illustrative only.
set -euo pipefail
TAG="1.4.3"
docker build -t "registry.example.com/guestbook:${TAG}" .
docker push "registry.example.com/guestbook:${TAG}"
export KUBECONFIG="${KUBECONFIG_PROD}"
helm upgrade --install guestbook ./chart \
  --namespace guestbook --create-namespace \
  --set image.tag="${TAG}"
kubectl rollout status deployment/guestbook -n guestbook --timeout=5m
```

The deployed image tag exists only in this run's arguments. Nothing in Git records that `prod` runs `1.4.3`.

**Hybrid: CI pushes to Git, Argo CD pulls.** The pipeline holds a Git deploy key for `guestbook-config` and an Argo CD API token that can only read and wait on `guestbook-prod`.

```bash
#!/usr/bin/env bash
# Pull model: CI writes the desired state to Git; Argo CD applies it. Illustrative only.
set -euo pipefail
TAG="1.4.3"
docker build -t "registry.example.com/guestbook:${TAG}" .
docker push "registry.example.com/guestbook:${TAG}"
git clone "git@git.example.com:platform/guestbook-config.git"
cd guestbook-config/envs/prod
kustomize edit set image "registry.example.com/guestbook:${TAG}"
git commit -am "guestbook prod: image ${TAG}"
git push origin main
argocd app wait guestbook-prod --health --timeout 600
```

`kustomize edit set image registry.example.com/guestbook:1.4.3` writes an `images` entry with `name: registry.example.com/guestbook` and `newTag: 1.4.3` into `kustomization.yaml`. In a stricter setup the commit goes to a branch and a pull request, and a human or a policy merges it.

The Application tracks `main` with automated sync, exactly as in [[01 - What GitOps Is]]:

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
    server: https://kubernetes.default.svc
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

Here Argo CD runs in the `prod` cluster itself (`https://kubernetes.default.svc`), so no credentials to `prod` exist outside it. To avoid waiting for the periodic refresh, Ravi points a webhook at `https://argocd.example.com/api/webhook` and sets the shared secret in `argocd-secret`:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: argocd-secret
  namespace: argocd
type: Opaque
stringData:
  webhook.github.secret: replace-with-a-long-random-value
```

`argocd-secret` also holds other Argo CD settings, so in practice the key is added to the existing Secret (for example with `kubectl edit` or a patch), not applied as a whole new object.

> [!info] Built from `docs/operator-manual/webhook.md`, `docs/operator-manual/declarative-setup.md` and `docs/user-guide/auto_sync.md` at v3.6.3, the Application CRD schema at v3.6.3 (validated by this book's checker), and the `kustomize edit set image` command help in kubernetes-sigs/kustomize (`kustomize/commands/edit/set/setimage.go`, read 2026-11-30). The shell scripts are illustrative and were not executed.

## Under the hood

**1. The webhook endpoint.** `server/server.go` registers `mux.HandleFunc("/api/webhook", acdWebhookHandler.Handler)`. In `util/webhook/webhook.go`, `(*ArgoCDWebhookHandler).Handler` caps the body with `http.MaxBytesReader` (the `webhook.maxPayloadSizeMB` limit; `defaultMaxWebhookPayloadSize = int64(50) * 1024 * 1024` in `util/settings/settings.go`), picks a parser by request header and lets it parse and verify the payload (`processWebhook`), and puts the result on an in-memory queue. A failed secret check is rejected: for GitHub the parser logs "GitHub webhook HMAC verification failed" and the request ends with `400` and "Webhook processing failed"; registry webhooks whose signature or secret check fails get `401 Unauthorized`. If the queue is full it answers `503` with "Queue is full, discarding webhook payload". That webhook is then simply lost, and the periodic refresh picks the change up later: the level-based safety net in action.

**2. Matching Applications.** `HandleEvent` extracts the repository web URLs, revision and changed files (`affectedRevisionInfo`), logs `Received push event repo: <url>, revision: <rev>, touchedHead: <bool>`, and lists Applications from the informer cache. For each Application source it checks `sourceRevisionHasChanged` (does the pushed revision match `targetRevision`?), `sourceUsesURL` (same repository?) and `path.AppFilesHaveChanged` against the refresh paths from the `argocd.argoproj.io/manifest-generate-paths` annotation (`util/app/path/path.go`, `GetSourceRefreshPaths`). Matching apps are queued for refresh, with random jitter once more than a threshold number of apps are affected.

**3. The "push" is an annotation.** `processAppRefresh` calls `argo.RefreshApp` (`util/argo/argo.go`), which sends a JSON merge patch that sets two annotations on the Application, `argocd.argoproj.io/refresh: normal` and a refresh timestamp, retrying on conflicts. No manifests, revisions or credentials from the payload reach the controller. That is why the docs can treat payloads as untrusted.

**4. The controller pulls.** The annotation change reaches the controller's Application informer, and `needRefreshAppStatus` (`controller/appcontroller.go`) sees `app.IsRefreshRequested()` and returns level `CompareWithLatestForceResolve` with reason `normal refresh requested`. The refresh then runs `CompareAppState` and the repo-server resolves the branch with `LsRemote` and fetches the commit (`reposerver/repository/repository.go`, `runRepoOperation`), exactly as for a timer-driven refresh. The controller removes the annotation afterwards (`handleRefreshAnnotation`).

**5. The poll path.** Without webhooks, the same refresh happens when the informer resync fires and `comparisonExpiry` finds `status.reconciledAt` older than `timeout.reconciliation` (default 120 seconds via `defaultAppResyncPeriod`, plus up to `defaultAppResyncPeriodJitter` of 60 seconds before the check runs). Details in [[12 - Reconciliation Timing and Webhooks]].

**6. Where the controller pushes.** When a sync runs, `SyncAppState` (`controller/sync.go`) gets the destination with `argo.GetDestinationCluster`, builds REST configurations from it (`destCluster.RawRestConfig()` and `destCluster.RESTConfig()`, defined on `Cluster` in `pkg/apis/application/v1alpha1/types.go`), and passes them to gitops-engine's `sync.NewSyncContext`. The sync context then applies resources against that API server. For `https://kubernetes.default.svc` (`KubernetesInternalAPIServerAddr` in `application_defaults.go`) this is the controller's own cluster; for any other destination, it is a remote API server reached with the credentials from a Secret labelled `argocd.argoproj.io/secret-type: cluster` (`LabelKeySecretType` and `LabelValueSecretTypeCluster` in `common/common.go`). The cluster cache also holds a watch open to every managed cluster ([[06 - The Cluster Cache]]), so a hub needs continuous connectivity to its spokes, not only at deploy time.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Commits take two to three minutes or more to deploy | No webhook; periodic refresh only | Configure webhooks; keep the periodic refresh as the safety net |
| Webhook configured but nothing refreshes | Repository URL in the payload does not match `repoURL`, `targetRevision` does not match the pushed branch, or `manifest-generate-paths` excludes the changed files | Check the `Received push event` log line and compare URL and revision with the Application |
| Git provider shows failed deliveries (HTTP 400) and `argocd-server` logs "GitHub webhook HMAC verification failed" (or the GitLab equivalent) | Shared secret mismatch between the Git provider and `argocd-secret` | Set the same value in both |
| Webhook deliveries fail with 503 "Queue is full" | A burst of events (for example a monorepo with many apps) | The periodic refresh will catch up; tune webhook parallelism and jitter ([[12 - Reconciliation Timing and Webhooks]]) |
| CI still has cluster-admin kubeconfigs after "moving to GitOps" | The push path was never removed | Delete the credentials; give CI only Git write and a read-only Argo CD token |
| A central Argo CD outage stops deploys to every cluster | Hub-and-spoke: one controller for all clusters | High availability for the hub ([[06 - Argo CD High Availability]]), or instances per cluster, or agents |
| Compromise of the central Argo CD exposes all clusters | Hub holds credentials for every spoke | Narrow cluster credentials, project restrictions, impersonation ([[06 - Sync Impersonation and Multi-Tenant Designs]]), or agents so the hub holds none |
| CI "deploys" succeed but `prod` differs from Git | CI runs `argocd app sync --local` or edits Applications directly | Remove the `override` permission from CI accounts; manage Applications from Git |

## Debugging

- **Did the webhook arrive?** `argocd-server` logs `Webhook handler started`, then `Received push event repo: <url>, revision: <rev>, touchedHead: <bool>`, then per app `refreshing app from webhook` and `Requested app '<name>' refresh`. `Ignoring webhook event` means no repository URL was recognised in the payload.
- **Webhook metrics:** `argocd_webhook_requests_total` (label `repo`) counts received events per repository; `argocd_webhook_handlers_in_flight` shows handlers currently running.
- **Did the controller pick it up?** Controller log `Refreshing app status (normal refresh requested), level (3)`.
- **Is the poll path working?** `kubectl get application <app> -n argocd -o jsonpath='{.status.reconciledAt}'` should advance every few minutes; a refresh caused by the timer logs `comparison expired, requesting refresh`.
- **Which way are credentials pointing?** `kubectl get secrets -n argocd -l argocd.argoproj.io/secret-type=cluster` lists every cluster registered through a Secret, which for a hub means every remote cluster it can push to. An empty list means no external cluster is registered, leaving only the built-in in-cluster destination.
- **Is the repo-server reaching Git?** Metrics `argocd_git_request_total` and `argocd_git_lsremote_fail_total` on the repo-server.

## When to use push or pull

| Situation | Prefer | Why |
|---|---|---|
| Long-lived services on Kubernetes, several environments | Pull | Drift detection, Git as audit trail, no cluster credentials in CI |
| Clusters behind firewalls, at the edge, or air-gapped | Pull with an in-cluster agent or the Argo CD Agent | Only outbound connections needed; keeps reconciling when disconnected |
| One small cluster, one team, low change rate | Either | Push is simpler; pull adds drift detection for little cost |
| Targets that are not declarative (VMs configured by scripts, SaaS APIs without declarative tools) | Push | There is nothing to reconcile against |
| Strict separation between who builds and who deploys | Pull | CI writes to Git; promotion is a reviewed commit |
| Ordered, imperative release steps (database migrations with manual gates) | Push, or pull with hooks and waves | Push expresses order naturally; pull needs hooks |
| Central visibility over many clusters | Pull, hub-and-spoke or agents | One UI over many clusters; choose topology by credential and network constraints |

## Sources

- OpenGitOps, GitOps Principles v1.0.0: https://github.com/open-gitops/documents/blob/v1.0.0/PRINCIPLES.md (read 2026-11-30)
- OpenGitOps, GLOSSARY.md on `main` ("Pull" entry, unreleased), commit 9752f1d: https://github.com/open-gitops/documents/blob/main/GLOSSARY.md (read 2026-11-30)
- `argo-cd` `docs/operator-manual/webhook.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/webhook.md
- `argo-cd` `docs/operator-manual/declarative-setup.md` at v3.6.3 (Clusters)
- `argo-cd` `docs/faq.md` at v3.6.3 ("How often does Argo CD check for changes")
- `argo-cd` `docs/user-guide/auto_sync.md` at v3.6.3
- `argo-cd` `server/server.go` at v3.6.3: `/api/webhook` registration
- `argo-cd` `util/webhook/webhook.go` at v3.6.3: `Handler`, `HandleEvent`, `processAppRefresh`, webhook metrics: https://github.com/argoproj/argo-cd/blob/v3.6.3/util/webhook/webhook.go
- `argo-cd` `util/argo/argo.go` at v3.6.3: `RefreshApp`, `GetDestinationCluster`
- `argo-cd` `util/app/path/path.go` at v3.6.3: `GetSourceRefreshPaths`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `webhook.github.secret`, `webhook.maxPayloadSizeMB`, `defaultMaxWebhookPayloadSize`
- `argo-cd` `pkg/apis/application/v1alpha1/application_annotations.go` at v3.6.3: `AnnotationKeyRefresh`, `AnnotationKeyManifestGeneratePaths`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `IsRefreshRequested`, `Cluster.RESTConfig`, `Cluster.RawRestConfig`
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go` at v3.6.3: `KubernetesInternalAPIServerAddr`
- `argo-cd` `common/common.go` at v3.6.3: `LabelKeySecretType`, `LabelValueSecretTypeCluster`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `needRefreshAppStatus`, `comparisonExpiry`, `handleRefreshAnnotation`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `runRepoOperation`
- `argo-cd` `cmd/argocd/commands/app.go` at v3.6.3: `argocd app wait` flags
- `argocd-agent` v0.11.0 `docs/concepts/architecture.md` and `docs/concepts/agent-modes.md`: https://github.com/argoproj-labs/argocd-agent/tree/v0.11.0/docs/concepts (read 2026-11-30)
- kubernetes-sigs/kustomize `kustomize/commands/edit/set/setimage.go` (command help for `edit set image`), `master` branch: https://github.com/kubernetes-sigs/kustomize/blob/master/kustomize/commands/edit/set/setimage.go (read 2026-11-30)

## Key takeaways

- "Push vs pull" hides three questions: who reads the desired state, what triggers change, and which way the network connection goes. OpenGitOps principle 3 is about the first.
- Pull matters because the agent can read the desired state at any time, which is what makes continuous reconciliation and drift detection possible.
- Push keeps cluster credentials in CI and needs inbound access to the API server; an in-cluster pull agent needs neither.
- Argo CD's webhooks are notifications. The handler only patches a refresh annotation; the controller then pulls from Git, so payloads can be treated as untrusted.
- A hub-and-spoke Argo CD pulls from Git but pushes to remote clusters with stored credentials. The Argo CD Agent reverses the connection so the hub holds no cluster credentials.
- The practical design is hybrid: CI pushes images and commits to Git, Argo CD pulls and reconciles, CI waits on the result with a narrowly scoped token.

## Common misconceptions

- **"Pull means the cluster never accepts inbound connections."** True for an in-cluster agent. A hub-and-spoke Argo CD connects into every spoke's API server.
- **"Webhooks make Argo CD a push system."** A webhook only requests a refresh. The controller still pulls the desired state from Git.
- **"An unauthenticated webhook lets an attacker deploy."** It can only trigger refreshes, which already happen every few minutes. The risk is load, not deployment, which is why the docs recommend a secret when Argo CD is publicly reachable.
- **"With pull, CI is no longer security-sensitive."** CI that can push to the tracked branch can change production. The attack becomes a visible, reviewable commit rather than a direct `kubectl apply`, but branch protection and review still carry the weight.
- **"`argocd app sync` from CI is push."** Without `--local` it triggers a sync of what is in Git. The state is still pulled.
- **"Pull is always slower."** With webhooks, the delay from merge to refresh is usually seconds; the periodic refresh remains as a backstop.

## Self-check questions

1. State the three questions that "push vs pull" blurs together, and which one OpenGitOps principle 3 answers.
2. Why can Argo CD's webhook endpoint accept unauthenticated payloads without letting an attacker deploy arbitrary manifests?
3. In a hub-and-spoke installation managing `staging` and `prod`, in which direction do connections go between the hub and `prod`, and where do the `prod` credentials live?
4. A webhook delivery is dropped because the queue is full. What happens to the change it announced?
5. Asha's CI pipeline has a deploy key for the config repository and an Argo CD token. List what each should be allowed to do in a hybrid pipeline, and what neither should allow.
6. What does the Argo CD Agent change about credential storage compared with hub-and-spoke?

> [!success]- Answers
> 1. Who reads the desired state from the store; what triggers a change; which way network connections go. Principle 3 answers the first: agents pull the desired state from the source.
> 2. Because the handler never uses the payload as desired state. It only matches Applications and patches the `argocd.argoproj.io/refresh` annotation with `argo.RefreshApp`; the controller then fetches manifests from the configured repository at the resolved revision. The worst an attacker can cause is extra refreshes (load).
> 3. The hub's application controller connects out to the `prod` API server (and keeps a watch open to it). The `prod` credentials are stored on the hub as a Secret labelled `argocd.argoproj.io/secret-type: cluster` in the Argo CD namespace.
> 4. It is lost, but the change is not: the next periodic refresh (by default within roughly two to three minutes) finds the new commit, because reconciliation is level-based and the webhook was only an optimization.
> 5. Deploy key: push commits (ideally to a branch for review) to `guestbook-config`. Argo CD token: read and wait on `guestbook-prod` (and, if desired, trigger a sync from Git). Neither should give cluster credentials, the `override` action (local manifests), or rights to edit Applications or projects.
> 6. The hub no longer stores credentials for workload clusters. Each agent authenticates to the central principal over an outbound connection, and reconciliation runs locally on each workload cluster.

## Exercises

1. Draw your current delivery pipeline and label, for each arrow, which of the three questions it answers and whether it is push or pull. Mark every place a cluster credential is stored.
2. Read `HandleEvent` in `util/webhook/webhook.go` at v3.6.3. Write down every condition an Application must meet to be refreshed by a webhook, and design one test case that should refresh and one that should not.
3. Design a migration from the push pipeline in the Example to the hybrid one, in steps that can each be rolled back. Where does the old pipeline's kubeconfig get deleted?
4. For a fleet of 40 clusters, half of them in factories with unreliable links, compare hub-and-spoke, instance per cluster and the Agent on: credential storage, inbound network needs, behaviour during a link outage, and central visibility.
5. If you have a test cluster: configure a webhook without a secret, send a hand-crafted payload naming your repository, and confirm from the logs that it only triggers a refresh.

## What changed in your mental model?

Before: push means CI deploys, pull means an agent in the cluster deploys, and GitOps is pull. After: pull is about the agent being able to read desired state at any time, which is what enables continuous reconciliation. Network direction and credential placement are separate choices. Argo CD always pulls from Git, but a hub pushes to its spokes; webhooks are pushed notifications that trigger a pull; and a healthy pipeline still has CI, pushing to Git instead of to clusters.

## Can you explain this to a teammate?

A security reviewer says: "Argo CD's webhook endpoint is internet-facing and unauthenticated, that is a critical finding." In two minutes, explain what the endpoint can and cannot cause, quote what the docs say about payloads, and say which controls you would still add (shared secret, payload size limit, network restrictions) and why.

## Red-team this design

> A platform team runs one central Argo CD that manages 60 clusters in hub-and-spoke mode, each registered with a cluster-admin service account token. The CI system keeps its old kubeconfigs "for emergencies". Developers trigger deploys by calling `argocd app sync --local ./manifests` from CI so that they do not have to wait for code review. The Git webhook is exposed publicly with no shared secret and no payload limit change. To deploy faster, `timeout.reconciliation` is set to `10s`.

What can go wrong?

> [!success]- Discussion
> - **Cluster-admin tokens for 60 clusters on one hub:** compromise of the central Argo CD (or of its namespace's Secrets) gives full control of every cluster. Scope cluster credentials, restrict projects, consider impersonation, or move to agents so the hub holds no cluster credentials.
> - **Old CI kubeconfigs kept:** the push path, with all its exposure, still exists. "For emergencies" credentials are a standing attack path and a source of drift. Remove them and define a break-glass procedure.
> - **`--local` sync from CI:** this bypasses Git entirely, so desired state is not versioned or reviewed, and it requires the `override` permission for CI. It is also refused when automated sync is enabled, so teams will turn automated sync off to make it work, losing reconciliation.
> - **Public webhook without a secret:** payloads cannot deploy anything, but anyone can trigger refresh storms across many apps, and there is no rate limiting. Add a shared secret, keep or lower `webhook.maxPayloadSizeMB`, and restrict source addresses where possible.
> - **`timeout.reconciliation: 10s`:** forces Git resolution and comparison for every app every ten seconds across 60 clusters, overloading the repo-server, Git server and controller. Use webhooks for speed and keep the periodic refresh at minutes.

## Common interview and system-design question

*"Our CI pipeline deploys to Kubernetes with kubectl. Should we switch to a pull-based GitOps tool, and what changes?"* A strong answer separates the three questions (who reads desired state, what triggers, network direction), then explains what pull adds: continuous reconciliation and drift detection, cluster credentials removed from CI, Git as the audit trail. It names the costs: an agent to run and secure, refresh latency (solved with webhooks), imperative steps moved into hooks. It proposes a hybrid pipeline in which CI builds images and commits to Git while the agent reconciles, and chooses a topology (instance per cluster, hub-and-spoke, or agents) by where credentials may live and which network paths exist. Strong candidates point out that the webhook is only a refresh trigger and that Git write access becomes the new crown jewel, protected by branch rules and review.

## What to build next

Read [[04 - Git as the Source of Truth]]: once Git is what the agent pulls, Git's own guarantees (protected branches, signed commits, who can push) become your deployment controls.

**Next:** [[04 - Git as the Source of Truth]]
