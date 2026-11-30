#argocd #applicationset #multi-cluster #scaling

# ApplicationSet controller architecture

> [!abstract] What you will learn
> - What the ApplicationSet controller is responsible for, and the much longer list of things it deliberately does not do.
> - The shape of the `ApplicationSet` resource: generators, template, policies, and the status the controller writes back.
> - The reconcile loop step by step at v3.6.3: generate parameters, render, validate, create or update, delete, record status, requeue.
> - What makes the controller reconcile an ApplicationSet: its own events, owned Application events, cluster Secret events, generator requeue timers, the refresh annotation and webhooks.
> - How generated Applications are owned and kept in line, and why a manual edit to one is reverted.
> - Every flag that shapes the controller's behaviour and scale: policy, namespaces, concurrency, rate limiting, leader election, dry run.
> - How to read ApplicationSet conditions, events, logs and metrics when Applications do not appear.

## The problem

Ravi runs Argo CD for 40 clusters and 60 services. Writing one `Application` per service per cluster means 2,400 hand-maintained manifests that differ in two or three fields each. App of apps ([[02 - App of Apps and Cluster Bootstrapping]]) moves the problem into a Helm chart or a directory of near-identical files, but someone still has to add a file whenever a cluster joins or a team creates a repository. What Ravi wants is a rule: "for every cluster labelled `env=prod`, deploy the `guestbook` chart", and for the rule to keep itself true as clusters come and go.

The ApplicationSet controller is that rule engine. An `ApplicationSet` resource pairs *generators*, which produce lists of parameters from some data source, with a *template* for an Application. The controller renders the template once per parameter set and makes the set of Applications in the cluster match the result. It is an Application factory, nothing more: the docs state its "sole responsibility" is to create, update and delete `Application` resources (`docs/operator-manual/applicationset/Argo-CD-Integration.md`). Everything after that, from manifest generation to sync, is the application controller's job ([[05 - The Application Controller]]).

This chapter is the controller's architecture and reconcile loop. The generators themselves are in [[02 - List, Cluster and Git Generators]] and [[03 - SCM Provider, Pull Request and Other Generators]]; combining them in [[04 - Matrix, Merge and Post Selectors]]; templating in [[05 - ApplicationSet Templates and Go Templates]]; policies, preserved fields and deletion in [[06 - Controlling Resource Modification and Deletion]]; RollingSync in [[07 - Progressive Syncs]]; and the security model in [[08 - ApplicationSet Security]].

## Where the controller sits

```mermaid
flowchart LR
    U["Ravi: kubectl or argocd appset"] -->|"create ApplicationSet"| K["Kubernetes API (Argo CD cluster)"]
    G["Git or SCM webhooks"] -->|":7000 /api/webhook"| AS["argocd-applicationset-controller"]
    K <-->|"watch ApplicationSets, Applications, Secrets"| AS
    AS -->|"gRPC GetGitFiles, GetGitDirectories, OCI"| RS["argocd-repo-server"]
    AS -->|"HTTPS REST"| SCM["SCM APIs: GitHub, GitLab, Bitbucket, Gitea, Azure DevOps, CodeCommit"]
    AS -->|"HTTP POST"| PL["Plugin generator services"]
    AS -->|"create, patch, delete Applications"| K
    K -->|"watch Applications"| AC["argocd-application-controller"]
    AC -->|"deploy"| C["Destination clusters"]
```

The controller is a separate Deployment, `argocd-applicationset-controller`, running the same multi-call `argocd` binary as every other component ([[01 - Argo CD Architecture Overview]]). It is built on controller-runtime, the Kubernetes SIG library for writing controllers, not on the hand-written informers the application controller uses. Its inputs and outputs:

| Talks to | Why | How |
|---|---|---|
| Kubernetes API of the cluster Argo CD runs in | Read ApplicationSets, Applications, AppProjects, cluster and credential Secrets, ConfigMaps; write Applications, ApplicationSet status and events | controller-runtime client with an informer cache |
| Repo server | Git and OCI generators list files and directories | gRPC, `applicationset/services/repo_service.go` |
| SCM provider APIs | SCM provider and pull request generators | HTTPS with tokens from Secrets |
| Plugin services | Plugin generator | HTTP POST |
| Other Kubernetes resources (any group) | Cluster decision resource generator reads them through a dynamic client | Kubernetes API |

What it does not do, per `Argo-CD-Integration.md`: it never creates resources other than Applications, never connects to destination clusters, and never uses Redis ([[07 - Redis and the Caching Layers]]). It also never syncs anything itself, with one exception: RollingSync (Beta) writes sync operations onto Applications ([[07 - Progressive Syncs]]).

> [!info] The API server runs generators too
> `argocd appset generate` and `argocd appset create --dry-run` render an ApplicationSet without creating it. The API server handles these in `server/applicationset/applicationset.go` (`Generate`, and `Create` with `dryRun`) by building its own generator set (`generators.GetGenerators`) and calling the same `template.GenerateApplications` the controller uses. So for dry runs the API server, not the controller, calls the repo server and SCM APIs. It refuses ApplicationSets whose template `project` contains `{{` ("the Argo CD API does not currently support creating ApplicationSets with templated `project` fields") and requires `applicationsets, create` RBAC on the ApplicationSet's project ([[02 - The RBAC Model and Policy Language]]).

## The ApplicationSet resource

`ApplicationSet` is a namespaced custom resource in `argoproj.io/v1alpha1`, short names `appset` and `appsets`, with a `status` subresource (`manifests/crds/applicationset-crd.yaml`). The Go types are in `pkg/apis/application/v1alpha1/applicationset_types.go`.

| Field | What it does | Covered in |
|---|---|---|
| `spec.generators[]` | One or more generators; each entry sets exactly one generator type plus an optional post `selector`. The results of all entries are concatenated | [[02 - List, Cluster and Git Generators]], [[03 - SCM Provider, Pull Request and Other Generators]], [[04 - Matrix, Merge and Post Selectors]] |
| `spec.template` | `metadata` (name, namespace, labels, annotations, finalizers) and an Application `spec` with placeholders | [[05 - ApplicationSet Templates and Go Templates]] |
| `spec.goTemplate`, `spec.goTemplateOptions` | Use Go `text/template` instead of the default `{{param}}` substitution | Same |
| `spec.templatePatch` | A templated patch applied after rendering, for fields the template cannot express | Same |
| `spec.syncPolicy.applicationsSync` | `create-only`, `create-update`, `create-delete` or `sync`: which writes the controller may make | [[06 - Controlling Resource Modification and Deletion]] |
| `spec.syncPolicy.preserveResourcesOnDeletion` | Keep generated Applications' resources when the ApplicationSet is deleted | Same |
| `spec.preservedFields`, `spec.ignoreApplicationDifferences` | Fields of generated Applications the controller leaves alone | Same |
| `spec.strategy` | `RollingSync` steps and `deletionOrder` (Beta) | [[07 - Progressive Syncs]] |
| `spec.applyNestedSelectors` | Deprecated and ignored; nested selectors always apply | [[04 - Matrix, Merge and Post Selectors]] |
| `status.conditions` | `ErrorOccurred`, `ParametersGenerated`, `ResourcesUpToDate`, plus `RolloutProgressing` and `InvalidRolloutConfig` for RollingSync | Below |
| `status.resources`, `status.resourcesCount` | Name, sync status and health of each generated Application | Below |
| `status.health` | Derived from the conditions | Below |
| `status.applicationStatus` | RollingSync step and status per Application (Beta) | [[07 - Progressive Syncs]] |

The controller has ten generators, registered in `applicationset/generators/utils.go`, `GetGenerators`, under the Go field names of `ApplicationSetGenerator`: `List`, `Clusters`, `Git`, `SCMProvider`, `ClusterDecisionResource`, `PullRequest`, `Plugin`, `Oci`, `Matrix` and `Merge`. Each implements the three-method `Generator` interface in `applicationset/generators/interface.go`:

```go
// not-validated: excerpt of applicationset/generators/interface.go at v3.6.3
type Generator interface {
	GenerateParams(appSetGenerator *argoprojiov1alpha1.ApplicationSetGenerator, applicationSetInfo *argoprojiov1alpha1.ApplicationSet, client client.Client) ([]map[string]any, error)
	GetRequeueAfter(appSetGenerator *argoprojiov1alpha1.ApplicationSetGenerator) time.Duration
	GetTemplate(appSetGenerator *argoprojiov1alpha1.ApplicationSetGenerator) *argoprojiov1alpha1.ApplicationSetTemplate
}
```

`GenerateParams` returns a list of parameter maps, one map per Application to create. `GetRequeueAfter` says how soon the data source should be polled again. `GetTemplate` returns the generator's own inline template, which is merged over `spec.template`. Matrix and Merge receive the other generators as children; at the deepest of their two nesting levels only the eight non-combining generators are allowed, because CRDs cannot express recursive types (comment on `ApplicationSetTerminalGenerator`).

## The reconcile loop

`ApplicationSetReconciler.Reconcile` in `applicationset/controllers/applicationset_controller.go` runs for one ApplicationSet at a time (up to `--concurrent-reconciliations` ApplicationSets in parallel). Every reconcile recomputes the full desired list of Applications from scratch; there is no incremental state.

```mermaid
sequenceDiagram
    participant Q as Work queue
    participant R as Reconcile
    participant Gen as Generators
    participant K as Kubernetes API
    Q->>R: namespace/name
    R->>K: get ApplicationSet (from cache)
    alt being deleted
        R->>K: drop ownerReferences if policy forbids delete, remove finalizer
    else normal
        R->>Gen: GenerateParams for each generator entry
        Gen-->>R: parameter sets (or error)
        R->>R: render template per parameter set, force namespace
        R->>K: validate: names, AppProject exists, destination resolves
        R->>K: list owned Applications (field index .metadata.controller)
        R->>K: create or patch desired Applications (policy permitting)
        R->>K: delete owned Applications no longer generated (policy permitting)
        R->>K: status: resources, conditions, health
        R->>K: remove refresh annotation if present
        R-->>Q: RequeueAfter = smallest generator interval
    end
```

In detail, in the order the code runs:

1. **Load.** Get the ApplicationSet from the cache. Not found: done.
2. **Deletion.** If `deletionTimestamp` is set: when the effective policy does not allow deletes, remove the ownerReferences from every generated Application so the Kubernetes garbage collector does not delete them; run reverse-order deletion if `strategy.deletionOrder: Reverse` is set (progressive syncs only); remove the `resources-finalizer.argocd.argoproj.io` finalizer from the ApplicationSet and stop. The cascade itself is Kubernetes garbage collection through ownerReferences, detailed in [[06 - Controlling Resource Modification and Deletion]].
3. **Generate and render.** `template.GenerateApplications` (`applicationset/controllers/template/template.go`) loops over `spec.generators`. For each entry `generators.Transform` (`generator_spec_processor.go`) merges the generator's inline template over `spec.template`, calls `GenerateParams`, and drops parameter sets that fail the entry's post `selector`. Each surviving parameter set is rendered into an Application, `templatePatch` is applied, and then `app.Namespace = applicationSetInfo.Namespace` is forced: a generated Application always lives in the ApplicationSet's namespace, whatever the template says. Errors from one entry do not stop the others from being computed, but the first error fails the whole step.
4. **Generation failed?** The controller sets `ErrorOccurred=True` with the reason (`ApplicationGenerationFromParamsError` or `RenderTemplateParamsError`) and returns with `RequeueAfter` of 3 minutes (`ReconcileRequeueOnValidationError`). It changes no Applications at all. This is the property that makes a broken SCM token or an unreachable repo server harmless: an error never looks like "zero Applications wanted".
5. **Validate.** `validateGeneratedApplications` rejects an Application with no name ("generateName is not supported"), a duplicate name, a `spec.project` that does not exist as an AppProject in the Argo CD namespace, or a destination that does not resolve to a known cluster (`argoutil.GetDestinationCluster`). Invalid Applications are skipped and reported in one `ErrorOccurred` condition with reason `ApplicationValidationError` (the last message, plus "(and N more)"); valid ones still proceed. The controller does not check that the project *permits* the source or destination; the application controller enforces that when it reconciles the Application ([[01 - AppProjects]]).
6. **Current state.** List Applications in the ApplicationSet's namespace whose controller ownerReference names this ApplicationSet, using a field index on `.metadata.controller` registered in `SetupWithManager`.
7. **Progressive sync bookkeeping** (only with `--enable-progressive-syncs`). RollingSync decides which Applications may sync now; otherwise stale `status.applicationStatus` is cleared.
8. **Create or update.** Valid Applications are sorted by name. If the effective policy allows updates (`sync`, `create-update`), `createOrUpdateInCluster` runs; otherwise `createInCluster` creates only Applications that do not exist yet. Up to `--concurrent-application-updates` writes run in parallel (default 1).
9. **Delete.** If the policy allows deletes (`sync`, `create-delete`), `deleteInCluster` deletes every owned Application whose name is not in the *generated* list. The generated list includes invalid Applications, so an Application that merely fails validation this time is not deleted. Before deleting, `removeFinalizerOnInvalidDestination` strips `resources-finalizer.argocd.argoproj.io` from an Application whose destination cluster no longer exists, so its deletion is not stuck forever waiting to clean up an unreachable cluster.
10. **Status.** `updateResourcesStatus` re-lists the owned Applications and writes `status.resources` (each Application's sync status and health) and `status.resourcesCount`, truncated to `--max-resources-status-count` entries (default 5000).
11. **Refresh annotation.** If `argocd.argoproj.io/application-set-refresh` is present, it is removed with a merge patch guarded by an optimistic lock.
12. **Requeue.** `getMinRequeueAfter` asks every generator for its interval and takes the smallest non-zero one. With no validation errors it sets `ResourcesUpToDate=True` ("All applications have been generated successfully"); with validation errors and no generator interval it still requeues after 3 minutes. The log line is `end reconcile in <duration>` with a `requeueAfter` field.

A failed write in steps 8 to 10 sets `ErrorOccurred` with `UpdateApplicationError`, `CreateApplicationError` or `DeleteApplicationError` and *returns the error*, which hands the retry to the work queue's rate limiter (see "Scale and tuning").

### How an Application is written

`createOrUpdateInCluster` normalizes the generated spec (`argoutil.NormalizeApplicationSpec`, "to avoid fighting with the application controller") and calls `utils.CreateOrUpdate` (`applicationset/utils/createOrUpdate.go`), Argo CD's own copy of controller-runtime's function:

- **Not found:** create it, with a controller ownerReference to the ApplicationSet (`controllerutil.SetControllerReference`). Event `created Application "<name>"`.
- **Found:** copy the generated `spec` over the live one, and the generated labels, annotations and finalizers over the live metadata, except for keys that are preserved: `spec.preservedFields`, the global `--preserved-annotations` and `--preserved-labels`, and always `notified.notifications.argoproj.io`, `argocd.argoproj.io/refresh` and `argocd.argoproj.io/hydrate`. The pre-delete and post-delete hook finalizers are also kept. Fields matched by `spec.ignoreApplicationDifferences` are neutralised on both sides. If live and desired are then equal, nothing is written; otherwise a JSON merge patch is sent and the event is `updated Application "<name>"`.
- **The operation field:** a generated `operation` is copied onto the live Application. That is how RollingSync starts syncs.

The consequence is the single most surprising behaviour for new users: the ApplicationSet owns the whole spec, labels, annotations and finalizers of its Applications. Edit a generated Application in the UI or with `kubectl` and the next reconcile reverts it, and since an owned Application's spec change triggers a reconcile (next section), "next" means seconds. The ways out (policy, `preservedFields`, `ignoreApplicationDifferences`) are in [[06 - Controlling Resource Modification and Deletion]].

### Status, conditions and health

`setApplicationSetStatusCondition` writes conditions through the status subresource with conflict retries, and skips the write if nothing changed. The conditions move together: `ResourcesUpToDate=True` implies `ErrorOccurred=False`, and `ErrorOccurred=True` implies `ResourcesUpToDate=False`. `ParametersGenerated` is `True` once generation succeeded in this reconcile, `False` with the error message otherwise.

`status.health` is computed by `ApplicationSetStatus.CalculateHealth` each time conditions are set: `ErrorOccurred=True` gives `Degraded`, else `RolloutProgressing=True` gives `Progressing`, else `ResourcesUpToDate=True` gives `Healthy`, else `Unknown`. It describes the ApplicationSet's own reconciliation, not the health of the generated Applications; those are in `status.resources`.

## What triggers a reconcile

`SetupWithManager` wires the controller with `For(ApplicationSet)`, `Owns(Application)` and `Watches(Secret)`, each filtered by predicates, plus a namespace filter (`ignoreNotAllowedNamespaces`) on every event.

| Trigger | Filter | Code |
|---|---|---|
| ApplicationSet created or deleted, or a generic event | Always | `getApplicationSetOwnsHandler` |
| ApplicationSet updated | Spec, labels, finalizers or `deletionTimestamp` changed; any annotation change except the removal of the refresh annotation; with progressive syncs, `status.applicationStatus` changed. Status-only updates by the controller itself do not trigger | `shouldRequeueForApplicationSet` |
| Owned Application created | Never: "we most likely created it" | `getApplicationOwnsHandler` |
| Owned Application deleted | Always, so a manually deleted Application is recreated | Same |
| Owned Application updated | Spec, labels, annotations or finalizers changed; with progressive syncs also health, sync status or operation phase. `status.reconciledAt` churn does not trigger | `shouldRequeueForApplication` |
| Secret created, updated or deleted with label `argocd.argoproj.io/secret-type: cluster` | Requeues every allowed ApplicationSet that has a Cluster generator at the top level or inside Matrix or Merge. It does not check the generator's selector ("TODO: only queue the AppGenerator if the labels match this cluster") | `clusterSecretEventHandler` in `clustereventhandler.go` |
| Generator interval | `RequeueAfter` from `getMinRequeueAfter` | Reconcile step 12 |
| Refresh annotation `argocd.argoproj.io/application-set-refresh` | Added by a user or the webhook handler; counts as an annotation change | `shouldRequeueForApplicationSet` |
| Webhook on port 7000 | Matches the payload against Git, pull request, OCI and plugin generators and sets the refresh annotation | `applicationset/webhook/webhook.go`, see [[03 - SCM Provider, Pull Request and Other Generators]] |

Default polling intervals, from each generator's `GetRequeueAfter`:

| Generator | Default interval | Override |
|---|---|---|
| List, Cluster | None: reconciled only on events | n/a (no `requeueAfterSeconds` field) |
| Git, OCI, Cluster decision resource | 3 minutes (`DefaultRequeueAfter`) | `requeueAfterSeconds`, or globally `ARGOCD_APPLICATIONSET_CONTROLLER_REQUEUE_AFTER` (`applicationsetcontroller.requeue.after`, 1 s to 1 year) |
| SCM provider, Pull request, Plugin | 30 minutes | `requeueAfterSeconds` |
| Matrix, Merge | The smallest non-zero interval of their children | Children's settings |

An ApplicationSet that uses only List and Cluster generators is never polled. That is correct, because its inputs are the ApplicationSet itself and cluster Secrets, and both produce events. A Cluster generator nested in a Matrix with a Git generator is polled on the Git interval.

> [!warning] Not the application controller's webhook
> Argo CD's `/api/webhook` on the API server refreshes Applications, never ApplicationSets ([[12 - Reconciliation Timing and Webhooks]]). The ApplicationSet controller has its own webhook server on port 7000, exposed by the ClusterIP Service `argocd-applicationset-controller`; you need a separate Ingress or route for it.

## Namespaces

By default the controller watches only its own namespace: `--applicationset-namespaces` is empty, the command appends the controller's namespace, and with exactly one namespace in the list the manager's cache is restricted to it. Setting `--applicationset-namespaces` (`applicationsetcontroller.namespaces`, entries may be globs or regular expressions, matched by `utils.IsNamespaceAllowed`) makes the cache cluster-wide and filters events by the list. The controller then refuses to start when SCM providers are enabled without an allow-list: "When enabling applicationset in any namespace using applicationset-namespaces, you must either set --enable-scm-providers=false or specify --allowed-scm-providers". The full model of ApplicationSets outside the Argo CD namespace, and why that check exists, is in [[08 - ApplicationSet Security]]; the matching Application feature is in [[05 - Applications in Any Namespace]].

Two invariants hold in every mode: generated Applications are created in the ApplicationSet's namespace (step 3), and AppProjects are always looked up in the Argo CD namespace (step 5).

## Configuration

All flags are in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, each backed by an environment variable that the shipped Deployment fills from `argocd-cmd-params-cm`. They are read at startup: change the ConfigMap, then restart the Deployment.

| `argocd-cmd-params-cm` key | Flag | Default | Effect |
|---|---|---|---|
| `applicationsetcontroller.policy` | `--policy` | `""` (ApplicationSets default to `sync`) | Controller-wide policy. When set explicitly, ApplicationSets cannot override it unless override is enabled |
| `applicationsetcontroller.enable.policy.override` | `--enable-policy-override` | `true` when policy is empty | Allow `spec.syncPolicy.applicationsSync` to override |
| `applicationsetcontroller.namespaces` | `--applicationset-namespaces` | empty | Extra namespaces to watch |
| `applicationsetcontroller.concurrent.reconciliations.max` | `--concurrent-reconciliations` | 10 | ApplicationSets reconciled in parallel |
| (none in the shipped manifest) | `--concurrent-application-updates` | 1 (1 to 200) | Parallel Application writes within one reconcile; env `ARGOCD_APPLICATIONSET_CONTROLLER_CONCURRENT_APPLICATION_UPDATES` |
| `applicationsetcontroller.requeue.after` | env only | 3m | Default interval of Git, OCI and cluster decision resource generators |
| `applicationsetcontroller.enable.leader.election` | `--enable-leader-election` | `false` | Lease `58ac56fa.applicationsets.argoproj.io` |
| `applicationsetcontroller.dryrun` | `--dry-run` | `false` | Every write is sent as a server-side dry run |
| `applicationsetcontroller.enable.progressive.syncs` | `--enable-progressive-syncs` | `false` | RollingSync (Beta) |
| `applicationsetcontroller.enable.scm.providers` | `--enable-scm-providers` | `true` | SCM provider and pull request generators |
| `applicationsetcontroller.allowed.scm.providers` | `--allowed-scm-providers` | empty (all) | Allow-list of custom SCM API URLs |
| `applicationsetcontroller.enable.tokenref.strict.mode` | `--token-ref-strict-mode` | `false` | Require `scm-creds` label on referenced Secrets |
| `applicationsetcontroller.global.preserved.annotations` / `.labels` | `--preserved-annotations` / `--preserved-labels` | empty | Keys never overwritten on any generated Application |
| `applicationsetcontroller.status.max.resources.count` | `--max-resources-status-count` | 5000 | Cap on `status.resources` |
| `applicationsetcontroller.webhook.parallelism.limit` | `--webhook-parallelism-limit` | 50 | Webhook worker goroutines |
| `repo.server` | `--argocd-repo-server` | `argocd-repo-server:8081` | Repo server address |
| `applicationsetcontroller.repo.server.timeout.seconds` | `--repo-server-timeout-seconds` | 60 | Repo server RPC timeout |
| `applicationsetcontroller.enable.new.git.file.globbing` | `--enable-new-git-file-globbing` | `false` | Git file generator glob semantics ([[02 - List, Cluster and Git Generators]]) |
| (none) | `--cache-sync-period` | 10h | Forced resync of the controller-runtime cache |
| `applicationsetcontroller.wq.*` | `--wq-bucket-size`, `--wq-bucket-qps`, `--wq-cooldown`, `--wq-basedelay`, `--wq-maxdelay`, `--wq-backoff-factor` | 500, unlimited, 0, 1ms, 16m40s, 1.5 | Work queue rate limiting |
| (none) | `--metrics-addr`, `--probe-addr`, `--webhook-addr` | `:8080`, `:8081`, `:7000` | Listen addresses |

The SCM-related flags (`--scm-root-ca-path`, `--scm-proxy-url`, `--scm-no-proxy`, `--enable-github-api-metrics`) are covered with those generators in [[03 - SCM Provider, Pull Request and Other Generators]].

### Scale and tuning

- **One active replica.** The shipped Deployment sets no `replicas` (so 1) and leader election is off. Two replicas without leader election would both write the same Applications; with `applicationsetcontroller.enable.leader.election: "true"` only the Lease holder reconciles, and the others are warm standbys. There is no sharding of ApplicationSets across replicas.
- **Parallelism.** `--concurrent-reconciliations` bounds how many ApplicationSets are in flight. Within one ApplicationSet, Application writes are sequential unless you raise `--concurrent-application-updates`; an ApplicationSet that generates 2,000 Applications pays for 2,000 sequential comparisons (cheap, from cache) and as many writes as actually changed.
- **Rate limiting.** The work queue uses `ratelimiter.NewCustomAppControllerRateLimiter`, the maximum of a token bucket (default burst 500, unlimited rate) and a per-item exponential backoff. Per-item backoff is disabled by default: with `--wq-cooldown` 0, `ItemExponentialRateLimiterWithAutoReset.When` always returns the 1 ms base delay. A reconcile that returns an error (a failed Application write) is therefore retried almost immediately and repeatedly. Generation errors do not do this, because they return no error and requeue after 3 minutes instead. `docs/operator-manual/high_availability.md` ("Rate Limiting ApplicationSet Reconciliations") describes enabling per-item backoff, for example `--wq-cooldown=30s --wq-maxdelay=2m`.
- **Data source load.** Each poll of each Git generator is a repo server call, each SCM or pull request poll is a set of API calls against rate-limited providers, and a cluster Secret change re-runs every ApplicationSet with a Cluster generator. Prefer webhooks to short intervals.
- **API load.** The Kubernetes client settings (`applicationsetcontroller.k8s.client.qps` and `.burst` in the shipped manifest) cap the controller's own API traffic.

## Example

Ravi deploys `guestbook` to `staging` and `prod` from one ApplicationSet, and configures the controller for a platform where only the platform team writes ApplicationSets: leader election with two replicas, a controller-wide `create-update` policy that tenants cannot override, and per-item backoff so that a failing write does not hot-loop.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: guestbook
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - list:
        elements:
          - cluster: staging
            url: https://staging.example.com
          - cluster: prod
            url: https://prod.example.com
  template:
    metadata:
      name: 'guestbook-{{.cluster}}'
      labels:
        app.kubernetes.io/name: guestbook
        env: '{{.cluster}}'
      finalizers:
        - resources-finalizer.argocd.argoproj.io
    spec:
      project: guestbook
      source:
        repoURL: https://git.example.com/platform/guestbook-config.git
        targetRevision: main
        path: 'envs/{{.cluster}}'
      destination:
        server: '{{.url}}'
        namespace: guestbook
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  applicationsetcontroller.enable.leader.election: "true"
  applicationsetcontroller.policy: create-update
  applicationsetcontroller.concurrent.reconciliations.max: "10"
  applicationsetcontroller.wq.cooldown.ns: "30000000000"
  applicationsetcontroller.wq.maxdelay.ns: "120000000000"
```

What happens, by the mechanisms above:

- The controller renders `guestbook-staging` and `guestbook-prod` in namespace `argocd`, each owned by the ApplicationSet. It checks that AppProject `guestbook` exists in `argocd` and that both destination URLs match registered cluster Secrets. If `prod.example.com` is not registered yet, `guestbook-prod` is skipped with `ApplicationValidationError` and `guestbook-staging` is still created; the ApplicationSet's health is `Degraded` until the cluster is added, and the 3-minute validation requeue picks it up.
- The List generator has no polling interval, so after the first reconcile nothing happens until someone edits the ApplicationSet or edits or deletes one of the two Applications. Registering the missing cluster does not wake it either, because cluster Secret events only requeue ApplicationSets that contain a Cluster generator. An unregistered cluster is therefore retried only through the 3-minute validation requeue.
- With `policy: create-update`, removing `prod` from the list does not delete `guestbook-prod`; it stays, no longer updated. The ApplicationSet's own `spec.syncPolicy.applicationsSync` is ignored because the policy is explicit and override is not enabled ([[06 - Controlling Resource Modification and Deletion]]).
- Someone patches `guestbook-prod`'s `targetRevision` by hand. The Application update event passes `shouldRequeueForApplication`, the ApplicationSet reconciles, and the next `CreateOrUpdate` patches it back to `main` within seconds.
- `wq.cooldown.ns` of 30 s and `wq.maxdelay.ns` of 2 minutes (both in nanoseconds) turn on per-item exponential backoff, so a write rejected by an admission webhook is retried at growing intervals rather than every millisecond.

> [!info] Built from `docs/operator-manual/applicationset/index.md`, `Argo-CD-Integration.md`, `Generators-List.md` and `docs/operator-manual/argocd-cmd-params-cm.yaml` and `docs/operator-manual/high_availability.md` at v3.6.3, and the code paths in Under the hood. The ApplicationSet was validated against the CRD at v3.6.3 by this book's checker; behaviour is derived from the code, not from a captured run.

## Under the hood

Startup, in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `NewCommand`:

1. Parse flags and environment variables. Append the controller's own namespace to `applicationSetNamespaces`. Look the `--policy` value up in `utils.Policies` (`applicationset/utils/policy.go`); an unknown value logs "Policy value can be: sync, create-only, create-update, create-delete, default value: sync" and exits.
2. Restrict the controller-runtime cache to the controller namespace when it is the only allowed one; otherwise require an SCM allow-list if SCM providers are enabled. Set the cache `SyncPeriod` from `--cache-sync-period`.
3. `ctrl.NewManager` with the metrics server (`--metrics-addr`, with `/debug/pprof/` added as an extra handler, served only when profiling is enabled), the health probe server, optional leader election with ID `58ac56fa.applicationsets.argoproj.io`, and a client with `DryRun` from `--dry-run`.
4. Build a `SettingsManager`, the Argo CD DB (`util/db`) for cluster and repository Secrets, and a cluster informer (`argosettings.NewClusterInformer`), and wait for it to sync.
5. `generators.NewSCMConfig` (allowed providers, root CA, proxy, GitHub App credentials, token strict mode), the repo server client with TLS settings, and `services.NewArgoCDService`.
6. `generators.GetGenerators` builds three maps: terminal generators, nested generators (terminal plus Matrix and Merge over terminal), and top-level generators (terminal plus Matrix and Merge over nested). That is where the two-level nesting limit is enforced.
7. `utils.NewCacheSyncingClient` wraps the manager client so that after the controller's own Application writes the informer store is updated immediately, avoiding a reconcile acting on a stale cache.
8. `webhook.NewWebhookHandler` reads the webhook secrets from `argocd-secret` once and starts the worker pool; `startWebhookServer` serves `/api/webhook` on `--webhook-addr`.
9. `appsetmetrics.NewApplicationsetMetrics`, the `ApplicationSetReconciler` struct, `progressivesync.NewManager`, `SetupWithManager`, `mgr.Start`.

Reconcile path, in `applicationset/controllers/applicationset_controller.go` unless noted:

1. `Reconcile`: load, deletion branch (`removeOwnerReferencesOnDeleteAppSet`, `ProgressiveSyncManager.PerformReverseDeletion`, finalizer removal), `migrateStatus`, finalizer for reverse deletion, `utils.CheckInvalidGenerators` (logs "ApplicationSet %s contains unrecognized generators").
2. `template.GenerateApplications` (`applicationset/controllers/template/template.go`) with `generators.Transform`, `mergeGeneratorTemplate`, `flattenParameters` for the post selector, `Renderer.RenderTemplateParams`, `renderTemplatePatch`, and the forced namespace.
3. `validateGeneratedApplications`, then `getCurrentApplications` (`client.MatchingFields{".metadata.controller": name}`, indexed by `appControllerIndexer`).
4. Progressive syncs: `PerformProgressiveSyncs`, `SyncDesiredApplications` (`applicationset/progressivesync/progressive_sync.go`).
5. `createOrUpdateInCluster` or `createInCluster`, with `utils.BuildIgnoreDiffConfig`, `utils.CreateOrUpdate`, `applyIgnoreDifferences`, preserved keys from `defaultPreservedAnnotations` and `defaultPreservedFinalizers`, and `SetControllerReference`. Errors are collected per Application and the error of the alphabetically first failing Application is returned (`firstAppError`).
6. `deleteInCluster` with `removeFinalizerOnInvalidDestination`.
7. `updateResourcesStatus` (`applicationset/status/resource_status.go`, `BuildResourceStatus`), the refresh annotation patch, `getMinRequeueAfter`, `setApplicationSetStatusCondition` and `ApplicationSetStatus.SetConditions` with `CalculateHealth` (`pkg/apis/application/v1alpha1/applicationset_types.go`).

Event wiring: `SetupWithManager`, `getApplicationSetOwnsHandler`, `shouldRequeueForApplicationSet`, `getApplicationOwnsHandler`, `shouldRequeueForApplication`, `ignoreNotAllowedNamespaces`, and `clusterSecretEventHandler.queueRelatedAppGenerators` with `nestedGeneratorsHaveClusterGenerator` in `clustereventhandler.go`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| No Applications appear; ApplicationSet `Degraded`, `ErrorOccurred` with `ApplicationGenerationFromParamsError` | A generator failed (repo server unreachable, bad token, missing ConfigMap). Nothing is created, updated or deleted | Read the condition message and the controller log; fix the source. Retries every 3 minutes |
| Some Applications missing, condition `ApplicationValidationError` | Template rendered no name, duplicate names, missing AppProject, or unknown destination cluster | Fix the template or register the cluster or project; only the last message is shown, check the log for all |
| Manual edits to a generated Application revert within seconds | The ApplicationSet owns spec, labels, annotations and finalizers | `ignoreApplicationDifferences`, `preservedFields`, or policy `create-only` ([[06 - Controlling Resource Modification and Deletion]]) |
| Deleting a generated Application does not stick | Owned delete events requeue the ApplicationSet, which recreates it | Remove the parameter set from the generator, or use a policy without updates and creates as needed |
| A new cluster appears but a Git-only ApplicationSet does not notice for minutes | Only Cluster generators are requeued on cluster Secret events | Wait for the Git interval, refresh the ApplicationSet, or use a Cluster generator |
| Git or SCM changes take minutes to half an hour to appear | Polling intervals: 3 minutes for Git, 30 for SCM and pull requests | Configure the ApplicationSet webhook; refresh with the annotation |
| Webhooks configured on the API server have no effect on ApplicationSets | `/api/webhook` on the API server does not touch ApplicationSets | Point webhooks at the ApplicationSet controller Service, port 7000 |
| A List-only ApplicationSet never retries after an unknown cluster is added | No polling interval; cluster Secret events only wake Cluster generators | The 3-minute validation requeue retries; or annotate to refresh |
| Controller CPU high, log full of the same write error | Failed writes are retried at the 1 ms base delay because per-item backoff is off by default | Fix the cause (often an admission webhook or quota); enable `--wq-cooldown` and `--wq-maxdelay` |
| Two controller replicas fight over Applications | Replicas raised without leader election | Enable `applicationsetcontroller.enable.leader.election` |
| ApplicationSets in another namespace are ignored | `applicationsetcontroller.namespaces` does not include it | Add the namespace and restart; see [[08 - ApplicationSet Security]] first |
| Controller exits at start with the "applicationset-namespaces" message | Namespaces enabled with SCM providers on and no allow-list | Set `allowed.scm.providers` or disable SCM providers |
| `status.resources` shows fewer Applications than exist | Truncated at `max.resources.count` (warning "Truncating ApplicationSet ... resource status") | Raise the limit; `status.resourcesCount` has the real total |
| Nothing is ever written | `applicationsetcontroller.dryrun: "true"` | Turn it off |

## Debugging

- **Conditions and health:** `kubectl -n argocd get applicationset guestbook -o jsonpath='{.status.conditions}'` and `{.status.health}`. `ParametersGenerated=False` means generation failed; `ResourcesUpToDate=False` with `ApplicationValidationError` means some Applications were skipped.
- **What would be generated:** `argocd appset generate guestbook.yaml` renders the Applications through the API server without creating anything; it needs `applicationsets, create` permission on the project.
- **Which Applications it owns:** `kubectl -n argocd get applicationset guestbook -o jsonpath='{.status.resources[*].name}'`, or list Applications and check `metadata.ownerReferences`.
- **Events:** `kubectl -n argocd get events --field-selector involvedObject.kind=ApplicationSet,involvedObject.name=guestbook`. Reasons `created`, `updated`, `Deleted`, and `Updated` for the invalid-destination finalizer removal. Unchanged Applications produce no event.
- **Controller log** (`kubectl -n argocd logs deploy/argocd-applicationset-controller`): `generated N applications`, `end reconcile in ...` with `requeueAfter`, `unable to generate applications: ...`, `error occurred during application validation`, `validation error found during application validation`, `failed to <action> Application`, `processing event for cluster secret`, `Truncating ApplicationSet ... resource status`. With `applicationsetcontroller.log.level: debug` (or `applicationsetcontroller.debug: "true"`), the merge patch sent for each update is logged as `patching application`, and every requeue decision is logged.
- **Force a reconcile with fresh data:** `kubectl -n argocd annotate applicationset guestbook argocd.argoproj.io/application-set-refresh=true`. The controller removes it at the end of the reconcile; the Git generator docs state that it also bypasses the repo server's revision cache ([[02 - List, Cluster and Git Generators]]).
- **Metrics** on port 8080 (`applicationset/metrics/metrics.go`): `argocd_appset_info{namespace,name,resource_update_status}` (the `ResourcesUpToDate` reason), `argocd_appset_owned_applications` (length of `status.resources`), `argocd_appset_reconcile` (histogram, seconds), `argocd_appset_labels` (with `--metrics-applicationset-labels`), and controller-runtime's work queue metrics such as `workqueue_depth{name="applicationset"}`. The progressive sync metrics are in [[07 - Progressive Syncs]]; GitHub API metrics in [[03 - SCM Provider, Pull Request and Other Generators]].

> [!question] Verify against current documentation
> The work queue metric label value `applicationset` is controller-runtime's default naming from the reconciled kind; it was not confirmed against a running controller. Check `/metrics` on port 8080 for the exact `name` label.

## When to use the ApplicationSet controller

| Situation | Use | Instead of |
|---|---|---|
| Same app on many clusters, chosen by label | ApplicationSet with a Cluster generator | One Application per cluster |
| One Application per directory or config file in a repo | ApplicationSet with a Git generator | App of apps with hand-written Application files |
| One Application per repository or per pull request | SCM provider or pull request generator | Scripts calling the Argo CD API |
| A handful of unrelated Applications, each different | Plain Applications or app of apps | An ApplicationSet whose template is mostly placeholders |
| Applications that people must tune by hand afterwards | Plain Applications, or ApplicationSet with `create-only` or ignore rules | An ApplicationSet with default `sync` policy that reverts every edit |
| Bootstrapping a cluster's add-ons | ApplicationSet with cluster labels (the docs' recommendation), or app of apps | Manual installs ([[02 - App of Apps and Cluster Bootstrapping]]) |
| Ordering rollouts across environments | RollingSync (Beta) | Many ApplicationSets synced by hand ([[07 - Progressive Syncs]]) |

The design trade-offs between the two composition models are in [[01 - App of Apps vs ApplicationSets]].

## Sources

- `argo-cd` `docs/operator-manual/applicationset/index.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Argo-CD-Integration.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators.md` and `Generators-Git.md` (refresh annotation, webhook note) at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Appset-Any-Namespace.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`applicationsetcontroller.*` keys)
- `argo-cd` `docs/operator-manual/high_availability.md` at v3.6.3, "Rate Limiting ApplicationSet Reconciliations"
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (AppSet Progressive Syncs: Beta)
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` at v3.6.3: `NewCommand`, flags and defaults, `startWebhookServer`
- `argo-cd` `applicationset/controllers/applicationset_controller.go` at v3.6.3: `Reconcile`, `validateGeneratedApplications`, `getMinRequeueAfter`, `SetupWithManager`, `createOrUpdateInCluster`, `createInCluster`, `deleteInCluster`, `removeFinalizerOnInvalidDestination`, `removeOwnerReferencesOnDeleteAppSet`, `updateResourcesStatus`, `setApplicationSetStatusCondition`, `shouldRequeueForApplication`, `shouldRequeueForApplicationSet`, `ReconcileRequeueOnValidationError`, `defaultPreservedAnnotations`, `defaultPreservedFinalizers`
- `argo-cd` `applicationset/controllers/clustereventhandler.go` and `applicationset/controllers/template/template.go` at v3.6.3
- `argo-cd` `applicationset/generators/interface.go`, `utils.go` (`GetGenerators`), `generator_spec_processor.go` (`Transform`), and each generator's `GetRequeueAfter` at v3.6.3
- `argo-cd` `applicationset/utils/createOrUpdate.go`, `policy.go`, `client.go`, `utils.go` (`IsNamespaceAllowed`, `CheckInvalidGenerators`) at v3.6.3
- `argo-cd` `applicationset/status/resource_status.go` and `applicationset/metrics/metrics.go` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` at v3.6.3: spec, status, condition types and reasons, `CalculateHealth`, `SetConditions`, `RefreshRequired`
- `argo-cd` `pkg/ratelimiter/ratelimiter.go` at v3.6.3
- `argo-cd` `server/applicationset/applicationset.go` at v3.6.3: `Create`, `Generate`, `validateAppSet`, `checkCreatePermissions`
- `argo-cd` `manifests/crds/applicationset-crd.yaml` and `manifests/base/applicationset-controller/` at v3.6.3
- `argo-cd` `common/common.go` at v3.6.3 (`AnnotationApplicationSetRefresh`)

## Key takeaways

- The ApplicationSet controller only creates, updates and deletes Applications in its own cluster. It never deploys, never contacts destination clusters and never uses Redis.
- Every reconcile recomputes the full desired list: generate parameters, render, force the ApplicationSet's namespace, validate, create or patch, delete what is no longer generated, write status.
- A generation error changes nothing, so a broken data source never deletes Applications. A generator that successfully returns an empty list does delete them.
- Generated Applications are owned through a controller ownerReference, and the ApplicationSet owns their spec, labels, annotations and finalizers; manual edits are reverted within seconds.
- Reconciles are triggered by ApplicationSet changes, owned Application changes and deletes, cluster Secret changes (Cluster generators only), generator intervals (3 minutes for Git, 30 for SCM and pull requests, none for List and Cluster), the refresh annotation and the controller's own webhook.
- Policy, namespaces, concurrency, leader election and rate limiting are startup flags fed from `argocd-cmd-params-cm`; one replica is active at a time.

## Common misconceptions

- **"The ApplicationSet controller deploys my apps."** It writes Application resources; the application controller deploys them.
- **"If the Git server is down, my Applications will be deleted."** A generator error stops the reconcile before any write. Only a successful empty result deletes.
- **"I can tweak a generated Application in the UI."** Not with the default `sync` policy; the next reconcile reverts it.
- **"The template's `metadata.namespace` decides where Applications are created."** The controller overwrites it with the ApplicationSet's namespace.
- **"The Argo CD webhook refreshes ApplicationSets."** The ApplicationSet controller has its own webhook on port 7000.
- **"Adding a cluster refreshes every ApplicationSet."** Only those with a Cluster generator, and all of them regardless of selector.
- **"Scaling the Deployment to three replicas spreads the load."** There is no sharding; without leader election the replicas conflict.

## Self-check questions

1. Name three things the ApplicationSet controller never does.
2. A Git generator's repository is deleted. What happens to the 50 Applications it generated, and why?
3. A template sets `metadata.namespace: team-a` and the ApplicationSet lives in `argocd`. Where are the Applications created?
4. Which events cause an ApplicationSet with a single Cluster generator to reconcile? Which do not?
5. A user changes `spec.source.targetRevision` on a generated Application. Walk through what happens next.
6. Why can an Application that fails validation survive while one that disappears from the generator output is deleted?
7. What does `status.health: Degraded` on an ApplicationSet tell you, and what does it not tell you?
8. You raise the controller to two replicas. What else must you change?

> [!success]- Answers
> 1. Create resources other than Applications, connect to destination clusters, use Redis, deploy or sync manifests (except RollingSync writing sync operations).
> 2. Nothing is deleted. The Git generator returns an error, `GenerateApplications` fails, the controller sets `ErrorOccurred` with `ApplicationGenerationFromParamsError` and requeues after 3 minutes without writing any Application.
> 3. In `argocd`. `GenerateApplications` sets `app.Namespace = applicationSetInfo.Namespace` after rendering.
> 4. Creating, deleting or changing the spec, labels, finalizers or annotations of the ApplicationSet; deleting an owned Application or changing its spec, labels, annotations or finalizers; any create, update or delete of a cluster Secret; the refresh annotation. Not: periodic timers (Cluster has no interval), owned Application creation, status-only changes such as `reconciledAt`, webhooks (they match Git, pull request, OCI and plugin generators only).
> 5. The Application update passes `shouldRequeueForApplication` (spec changed), so the ApplicationSet is queued. Reconcile regenerates the desired spec, `CreateOrUpdate` finds a difference and sends a merge patch restoring the generated `targetRevision`, unless the field is covered by `ignoreApplicationDifferences`.
> 6. Deletion compares owned Applications against the generated list, which includes invalid Applications; only Applications absent from the generated list are deleted. Validation failures only skip creation or update.
> 7. That `ErrorOccurred=True` in the last reconcile: generation, validation or a write failed. It says nothing about whether the generated Applications are healthy; see `status.resources` for that.
> 8. Enable leader election (`applicationsetcontroller.enable.leader.election: "true"`), so only one replica reconciles. The second replica adds availability, not throughput.

## Exercises

1. Read `shouldRequeueForApplicationSet` and compare it with its comment "Requeue only when the refresh annotation is newly added". Which annotation changes actually trigger a reconcile? Write down a case where the comment and the code disagree.
2. Read `getMinRequeueAfter` and the Matrix generator's `GetRequeueAfter`. Predict the requeue interval of an ApplicationSet with two top-level generators: a Git generator with `requeueAfterSeconds: 600` and a Matrix of a Cluster generator and a pull request generator with defaults.
3. Design the controller configuration for a platform where tenants write ApplicationSets in their own namespaces but must never delete Applications through them. Which flags, which ConfigMap keys, and what must you read in [[08 - ApplicationSet Security]] before enabling it?
4. Trace `CreateOrUpdate` for an Application whose live object has an extra annotation `example.com/owner: asha` that the template does not set. Is it removed? What would keep it?
5. An ApplicationSet generates 3,000 Applications and a template change touches all of them. Estimate the reconcile duration with `--concurrent-application-updates` at 1 and at 20, and list what else (admission webhooks, API rate limits) bounds it.

## What changed in your mental model?

Before: an ApplicationSet is a template engine that spits out Applications once. After: it is a level-based controller that recomputes the entire desired set on every reconcile and drives the Applications toward it, owning their spec and metadata, waking up on its own events, owned-Application events, cluster Secret events, per-generator timers and webhooks. Its safety property is that errors stop all writes, its sharp edge is that a successful empty answer deletes, and everything about the Applications after they exist belongs to the application controller.

## Can you explain this to a teammate?

A teammate edited `targetRevision` on a generated Application to test a branch, and it "keeps changing back". In two minutes, explain who owns that field, which event made the ApplicationSet reconcile, what `CreateOrUpdate` did, and the three supported ways to make such an edit stick.

## Red-team this design

> To scale ApplicationSets, a platform team runs `argocd-applicationset-controller` with three replicas and default settings. Tenants may create ApplicationSets in `argocd` through a GitOps repository that anyone can merge to. To let teams tweak their Applications, the team tells them to edit generated Applications in the UI. To stop accidental deletions, they rely on "the controller never deletes when Git is down". All webhooks from GitHub point at `https://argocd.example.com/api/webhook`.

What can go wrong?

> [!success]- Discussion
> - **Three replicas, no leader election:** three controllers reconcile the same ApplicationSets and write the same Applications, causing conflicts and churn. There is no sharding; enable leader election and treat extra replicas as standbys.
> - **UI edits:** the default `sync` policy reverts them within seconds. Use `ignoreApplicationDifferences` or `preservedFields` for the fields teams may tune, or a different design.
> - **"Never deletes when Git is down":** true for errors, but a merged change that empties a list, a Git file generator glob that stops matching, or a directory rename produces a successful smaller result, and the default `sync` policy deletes the missing Applications, cascading to their resources if they carry the resources finalizer. Consider `create-update` as the controller policy, `preserveResourcesOnDeletion`, and review on the GitOps repository ([[06 - Controlling Resource Modification and Deletion]]).
> - **Anyone can merge ApplicationSets into `argocd`:** an ApplicationSet in the Argo CD namespace can template any project and any destination the generator allows; the controller only checks that the project exists. Restrict who can write there and fix `project` per ApplicationSet ([[08 - ApplicationSet Security]]).
> - **Webhooks on the API server:** they refresh Applications but never ApplicationSets; new directories and pull requests wait for polling. Expose the ApplicationSet controller's port 7000 with its own Ingress and secret.
> - **Default rate limiting:** a write rejected repeatedly (for example by an admission policy) is retried at the 1 ms base delay; enable per-item backoff.

## Common interview and system-design question

*"How does the Argo CD ApplicationSet controller work, and what happens if its data source fails?"* A strong answer describes the CRD (generators plus template), the controller-runtime reconcile that regenerates the full desired set, forces the namespace, validates names, projects and destinations, creates or patches owned Applications and deletes ones no longer generated, subject to the `applicationsSync` policy. It explains the triggers: own and owned events, cluster Secret events for Cluster generators, per-generator polling (3 and 30 minutes), the refresh annotation and the separate webhook. On failure it states that generation errors abort before any write and requeue in 3 minutes, while a successful empty result deletes, and it proposes `create-update` or `create-only` policies, `preserveResourcesOnDeletion` and review controls. Strong candidates mention that the controller owns generated Applications' spec and metadata, that it never touches destination clusters, and that it scales vertically with one leader.

## What to build next

Write an ApplicationSet with a List generator for two of your clusters, run `argocd appset generate` on it before applying, then apply it and watch its conditions, events and `status.resources`. Edit one generated Application by hand and watch it revert. Then learn the generators that make ApplicationSets dynamic: [[02 - List, Cluster and Git Generators]].

**Next:** [[02 - List, Cluster and Git Generators]]
