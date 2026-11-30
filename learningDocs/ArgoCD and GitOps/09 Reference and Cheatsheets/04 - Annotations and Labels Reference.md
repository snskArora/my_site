#argocd #reference #sync #diff #health

# Annotations and labels reference

> [!abstract] What you will learn
> - Every `argocd.argoproj.io/*` annotation and label Argo CD v3.6.3 defines, which object it belongs on, the values the code accepts and what it does.
> - The `link.`, `notice.` and `pref.` UI annotations, the notifications annotations and the finalizer names that sit next to them.
> - The Helm and Kubernetes annotations Argo CD interprets (`helm.sh/hook`, `helm.sh/hook-weight`, `helm.sh/resource-policy`, `kubectl.kubernetes.io/last-applied-configuration`).
> - The labels and annotations Argo Rollouts v1.10.2, Argo Workflows v4.1.7 and Argo Events v1.9.11 write or read, as the book's chapters use them.
> - Where the code at the tag differs from the official annotations page, so you know which one to trust.

An **annotation** is free-form key/value metadata on a Kubernetes object that tools read but selectors cannot match; a **label** is short key/value metadata that label selectors can match. Every row below names the object the key belongs on, the values the code accepts, the effect, the code that reads or writes it at the pinned tag, and the chapter that explains it. The official list is `docs/user-guide/annotations-and-labels.md` in `argo-cd` at v3.6.3; where the code says something different, the row follows the code and the last section lists the differences.

Notation: "CSV" means a comma-separated list read by `GetAnnotationCSVs` (`gitops-engine/pkg/sync/resource/annotations.go`), which trims spaces and drops duplicates but stays case-sensitive. A "boolean" is parsed with Go's `strconv.ParseBool` (`true`, `1`, `t`, `TRUE` and so on) unless the row says the code compares with the exact string `"true"`. RFC 3339 is the internet timestamp format `2026-11-30T19:01:29Z`.

## Argo CD annotations on managed resources

These go on the objects an Application deploys (the manifests in Git), not on the Application.

| Key | Values | Effect | Read by (argo-cd v3.6.3) | Chapter |
|---|---|---|---|---|
| `argocd.argoproj.io/sync-wave` | Integer, default `0`, negatives allowed | Orders the object inside its phase: lower waves are applied first and must be healthy before the next wave starts. A missing or non-integer value falls back to `helm.sh/hook-weight`, then `0` | `gitops-engine/pkg/sync/syncwaves/waves.go`, `Wave` | [[06 - Sync Phases, Waves and Hooks]] |
| `argocd.argoproj.io/hook` | CSV of `PreSync`, `Sync`, `PostSync`, `SyncFail`, `Skip`; Argo CD adds `PreDelete`, `PostDelete` | Makes the object a hook that runs in the named phases instead of being applied as a normal resource. `Skip` alone means "never apply". If any Argo CD value is present, `helm.sh/hook` is ignored | `gitops-engine/pkg/sync/hook/hook.go`, `IsHook`, `Types`, `Skip`; `gitops-engine/pkg/sync/common/types.go`, `NewHookType`; `controller/hook.go`, `hookTypeAnnotations` | [[06 - Sync Phases, Waves and Hooks]], [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `argocd.argoproj.io/hook-delete-policy` | CSV of `HookSucceeded`, `HookFailed`, `BeforeHookCreation` | When the hook object is deleted. Values from `helm.sh/hook-delete-policy` are added, not overridden. With no policy at all the default is `BeforeHookCreation` | `gitops-engine/pkg/sync/hook/delete_policy.go`, `DeletePolicies` | [[06 - Sync Phases, Waves and Hooks]] |
| `argocd.argoproj.io/sync-options` | CSV. Resource-level values the code reads: `Prune=false`, `Prune=confirm`, `Delete=false`, `Delete=confirm`, `PruneLast=true`, `Replace=true`, `Force=true`, `ServerSideApply=true`, `ServerSideApply=false`, `Validate=false`, `SkipDryRunOnMissingResource=true` | Per-object sync behaviour. `Prune` and `Delete` on the object override the Application's value; the others turn the behaviour on for this object, and `ServerSideApply=false` opts it out of application-wide server-side apply. `ServerSideApply=true` on the desired object also switches its diff to server-side diff | `gitops-engine/pkg/sync/sync_context.go` (`isPruningDisabled`, `objRequiresPruneConfirmation`, `shouldUseServerSideApply`, `applyObject`); `controller/appcontroller.go`, `shouldBeDeleted`; `gitops-engine/pkg/diff/diff.go`, `Diff` | [[05 - Sync Options]] |
| `argocd.argoproj.io/compare-options` | `IgnoreExtraneous` | On a live object that is not in Git, stops it from making the Application `OutOfSync`. The object itself still shows `OutOfSync` and still counts for health | `controller/state.go`, `CompareAppState` (`HasAnnotationOption(obj, ..., "IgnoreExtraneous")`) | [[03 - Diff Customization and ignoreDifferences]] |
| `argocd.argoproj.io/ignore-differences` | YAML with a `jsonPointers` list (JSON Pointer, RFC 6901, is a `/`-separated path into a JSON document) | Ignores those fields of this one object in the diff. Read from the desired object only; a parse error or an empty list is skipped silently. Appended to `spec.ignoreDifferences` | `util/argo/diff/ignore.go`, `ExtractIgnoreDifferencesFromAnnotations`, `resolvedIgnores` | [[03 - Diff Customization and ignoreDifferences]] |
| `argocd.argoproj.io/ignore-healthcheck` | Exactly `"true"` | On an immediate child of the Application, leaves its health out of the Application's aggregated health | `controller/health.go`, `setApplicationHealth` | [[09 - Health Assessment and Lua Health Checks]] |
| `argocd.argoproj.io/ignore-restart-policy` | Exactly `"true"` | A running Pod with `restartPolicy: Never` or `OnFailure` is assessed like a long-running Pod (Healthy when running and ready) instead of Progressing until it completes. No effect on hook Pods | `gitops-engine/pkg/health/health_pod.go`, `getCorev1PodHealth` | [[09 - Health Assessment and Lua Health Checks]] |
| `argocd.argoproj.io/ignore-resource-updates` | Boolean | On an object that no Application tracks, opts it into manifest hashing so that `resource.customizations.ignoreResourceUpdates` rules can suppress its update events. Tracked objects and Applications are always hashed | `controller/cache/cache.go`, `shouldHashManifest` | [[06 - The Cluster Cache]] |
| `argocd.argoproj.io/tracking-id` | `<app instance name>:<group>/<kind>:<namespace>/<name>`; written by Argo CD | The resource-tracking marker for the `annotation` (default) and `annotation+label` methods. A value that does not parse, or that names a different object, makes the object untracked or "not self-referenced" | `util/argo/resource_tracking.go`, `SetAppInstance`, `BuildAppInstanceValue`, `ParseAppInstanceValue`, `GetAppName` | [[04 - Resource Tracking]] |
| `argocd.argoproj.io/installation-id` | The `installationID` from `argocd-cm`; written by Argo CD | Written next to the tracking ID when an installation ID is set, removed when it is not. With an ID set, an object whose installation ID differs is not considered tracked, so several instances can share a cluster | `util/argo/resource_tracking.go`, `getAppInstanceValue`, `SetAppInstance` | [[04 - Resource Tracking]] |
| `argocd.argoproj.io/ignore-default-links` | Boolean | Stops the UI from generating links from this Ingress or Gateway's hosts and addresses. Does not affect `link.argocd.argoproj.io/*` | `controller/cache/info.go`, `populateIngressInfo`, `populateGatewayInfo` | [[04 - Deep Links, External URLs, Badges and UI Customization]] |

## Argo CD annotations on Applications

| Key | Values | Effect | Read by (argo-cd v3.6.3) | Chapter |
|---|---|---|---|---|
| `argocd.argoproj.io/refresh` | `normal` or `hard` (any other value means `normal`) | Requests a refresh; `hard` also invalidates the manifest cache. The controller removes it when the refresh is done. Set by `argocd app get --refresh/--hard-refresh`, the UI and the API server's `Get` with `refresh` | `pkg/apis/application/v1alpha1/types.go`, `IsRefreshRequested`; `controller/appcontroller.go`, `handleRefreshAnnotation`; `util/argo/argo.go`, `RefreshApp` | [[01 - Refresh, Hard Refresh and Sync]] |
| `argocd.argoproj.io/refresh-timestamp` | RFC 3339 with nanoseconds; written by Argo CD | Identifies one refresh request. The controller removes both annotations with a JSON Patch `test` on this value, so a request that arrives during a refresh is not lost | `controller/appcontroller.go`, `handleRefreshAnnotation`, `removeRefreshAnnotationCombo` | [[01 - Refresh, Hard Refresh and Sync]] |
| `argocd.argoproj.io/hydrate` | `normal` or `hard` | Requests hydration of `spec.sourceHydrator` (Beta). `normal` checks the dry source for changes, `hard` hydrates even when the dry revision is unchanged. Removed once consumed | `types.go`, `IsHydrateRequested`; `controller/hydrator_dependencies.go` | [[09 - The Source Hydrator]] |
| `argocd.argoproj.io/hydrate-timestamp` | RFC 3339 with nanoseconds; written by Argo CD | Same role as `refresh-timestamp`, for hydration | `controller/hydrator_dependencies.go` (`handleRefreshAnnotation` with the hydrate keys) | [[09 - The Source Hydrator]] |
| `argocd.argoproj.io/manifest-generate-paths` | `;`-separated paths. Relative paths are joined to the source path; a leading `/` means repository root; glob patterns (`filepath.Match`) work | A webhook push, or a new commit found by polling, refreshes the app or regenerates manifests only if a changed file falls under one of the paths. With the Source Hydrator, the sync source ignores it and the dry source uses it | `util/app/path/path.go`, `GetSourceRefreshPaths`, `AppFilesHaveChanged`; `controller/state.go`; `reposerver/repository/repository.go` | [[12 - Reconciliation Timing and Webhooks]], [[05 - Manifest Generation at Scale]] |
| `argocd.argoproj.io/skip-reconcile` | Boolean | **Alpha.** The controller does not reconcile the Application at all (no refresh, no status update, no sync) | `controller/appcontroller.go`, `canProcessAppWithDestination` | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `argocd.argoproj.io/compare-options` | CSV of `ServerSideDiff=true`, `ServerSideDiff=false`, `IncludeMutationWebhook=true` | `ServerSideDiff=true` turns on server-side diff for this app; `ServerSideDiff=false` turns it off whatever else is set (controller flag, `ServerSideApply=true`). `IncludeMutationWebhook=true` keeps mutating-webhook changes in the server-side diff | `controller/state.go`, `shouldUseServerSideDiff`, `CompareAppState` | [[02 - How Diffing Works]] |
| `argocd.argoproj.io/client-side-apply-migration-manager` | A field manager name; default `kubectl-client-side-apply` | Which field manager's fields are migrated to `argocd-controller` before a server-side apply. Must be on the Application; no effect on managed resources | `controller/sync.go`, `SyncAppState` | [[05 - Sync Options]] |
| `argocd.argoproj.io/deletion-approved` | RFC 3339 timestamp; set by `argocd app confirm-deletion` and the UI | Confirms pending `Prune=confirm` or `Delete=confirm` work. Valid when the time is at or after the moment confirmation became required | `types.go`, `IsDeletionConfirmed`; `cmd/argocd/commands/app.go` | [[05 - Sync Options]], [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `argocd.argoproj.io/managed-by-url` | An `http` or `https` URL | The URL of the Argo CD instance that manages this Application, so the UI and deep links point to that instance. An invalid URL adds an `InvalidSpecError` condition | `util/argo/argo.go`, `ValidateManagedByURL`; `controller/cache/info.go`, `populateApplicationInfo`; `server/deeplinks/deeplinks.go` | [[04 - Deep Links, External URLs, Badges and UI Customization]], [[02 - App of Apps and Cluster Bootstrapping]] |
| `argocd.argoproj.io/ignore-differences` | As on resources | Works on an Application only where that Application is itself a desired object of a parent (app of apps, or an ApplicationSet-generated Application compared by its parent) | `util/argo/diff/ignore.go` | [[03 - Diff Customization and ignoreDifferences]] |
| `notifications.argoproj.io/*` | See [Notifications](#notifications-annotations) | Subscriptions and delivery state | notifications-engine | [[01 - Notifications]] |

## Argo CD annotations on ApplicationSets

| Key | Values | Effect | Read by (argo-cd v3.6.3) | Chapter |
|---|---|---|---|---|
| `argocd.argoproj.io/application-set-refresh` | Presence counts; the webhook writes `"true"` | Requests an immediate reconcile of the ApplicationSet; the controller deletes it at the end of reconciliation. Set by the ApplicationSet webhook server for matching Git and pull request events | `applicationset/webhook/webhook.go`; `applicationset/controllers/applicationset_controller.go` (delete after reconcile, update predicate); `applicationset_types.go`, `RefreshRequired` | [[01 - ApplicationSet Controller Architecture]], [[02 - List, Cluster and Git Generators]] |

On generated Applications the controller keeps `notified.notifications.argoproj.io`, `argocd.argoproj.io/refresh` and `argocd.argoproj.io/hydrate` even though the template does not set them (`defaultPreservedAnnotations`), plus the PreDelete and PostDelete finalizers (`defaultPreservedFinalizers`). See [[06 - Controlling Resource Modification and Deletion]].

## Labels and annotations on Secrets and ConfigMaps

| Key | On | Values | Effect | Read by (argo-cd v3.6.3) | Chapter |
|---|---|---|---|---|---|
| `argocd.argoproj.io/secret-type` (label) | Secrets in the Argo CD namespace (SCM tokens: the ApplicationSet's namespace) | `cluster`, `repository`, `repo-creds`, `repository-write`, `repo-write-creds`, `scm-creds` | Declares the Secret a cluster, a repository, a credential template, a write repository or write template (used by the commit server for hydration), or an SCM token. The cluster informer selects `secret-type=cluster`; `scm-creds` is required on `tokenRef` Secrets only in token-ref strict mode | `common/common.go` (`LabelValueSecretType*`); `util/settings/cluster_informer.go`; `util/db/repository_secrets.go`; `applicationset/utils/kubernetes.go`, `GetSecretRef` | [[01 - Cluster Management and Credentials]], [[08 - Private Repositories and Credential Templates]], [[08 - The Commit Server]], [[08 - ApplicationSet Security]] |
| `app.kubernetes.io/part-of: argocd` (label) | `argocd-cm`, `argocd-rbac-cm` and the other settings ConfigMaps; any Secret referenced as `$<secret>:<key>` | `argocd` | The settings informer only sees ConfigMaps with this label, and only Secrets with it can be referenced from settings | `util/settings/settings.go` (`partOfArgoCDSelector`, `tweakConfigMap`, `isSettingsObject`) | [[09 - Configuration Surfaces]] |
| `managed-by` (annotation) | Cluster and repository Secrets | `argocd.argoproj.io`; written by Argo CD | Marks a Secret created through the API or CLI. Deleting the cluster or repository through Argo CD deletes such a Secret; a Secret without it (created declaratively) only loses its `secret-type` label | `util/db/secrets.go`, `addSecretMetadata`, `deleteSecret` | [[01 - Cluster Management and Credentials]] |
| `argocd.argoproj.io/skip-reconcile` (annotation) | Cluster Secret | Boolean | The shard filter treats the cluster as unmanaged, so no Application targeting it is reconciled | `controller/sharding/cache.go`, `isManagedShard` | [[04 - Controller Sharding and Dynamic Cluster Distribution]], [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `argocd.argoproj.io/refresh` (annotation) | Cluster Secret | RFC 3339 timestamp; written by Argo CD | Stores `refreshRequestedAt` (cluster cache invalidation requested through the API). Excluded from cluster generator parameters | `util/db/cluster.go`, `clusterToSecret`, `SecretToCluster`; `applicationset/generators/cluster.go`, `excludedClusterAnnotations` | [[01 - Cluster Management and Credentials]] |
| `argocd.argoproj.io/auto-label-cluster-info` (label) | Cluster Secret | Exactly `"true"` | Opts the Secret into the next row | `controller/clusterinfoupdater.go`, `updateClusterLabels` | [[01 - Cluster Management and Credentials]] |
| `argocd.argoproj.io/kubernetes-version` (label) | Cluster Secret | Kubernetes version, written by the controller | Lets cluster generator selectors match on version | `controller/clusterinfoupdater.go`, `updateClusterLabels` | [[02 - List, Cluster and Git Generators]] |

## Tracking and component labels

| Key | On | Values | Effect | Source | Chapter |
|---|---|---|---|---|---|
| `app.kubernetes.io/instance` | Managed resources | Application instance name | Default tracking label key for the `label` and `annotation+label` methods; overridden by `application.instanceLabelKey`. Under `annotation+label` the value is truncated to 63 characters | `util/settings/settings.go`, `GetAppInstanceLabelKey`; `util/argo/resource_tracking.go`, `SetAppInstance`, `TruncateLabel` | [[04 - Resource Tracking]] |
| `argocd.argoproj.io/instance` | Managed resources | Application instance name | Not a constant in the code: the key the docs recommend for `application.instanceLabelKey`, to avoid clashing with charts that set `app.kubernetes.io/instance` | `docs/user-guide/annotations-and-labels.md` | [[04 - Resource Tracking]] |
| `applications.argoproj.io/app-name` | Managed resources | Application name | Legacy (v0.10 and earlier) label key. Only effect left: if you set it as `instanceLabelKey`, `SetAppInstanceLabel` also writes it into Deployment, ReplicaSet, StatefulSet and DaemonSet pod templates | `common/common.go`, `LabelKeyLegacyApplicationName`; `util/kube/kube.go`, `SetAppInstanceLabel` | [[04 - Resource Tracking]] |
| `app.kubernetes.io/name`, `app.kubernetes.io/component=repo-server` | Argo CD's own Pods and Services | Component names (`argocd-redis`, `argocd-repo-server` ...) | The CLI's `--core` mode and `argocd admin` commands find Redis, repo-server and controller Pods by these labels | `cmd/argocd/commands/headless/headless.go`; `cmd/argocd/commands/admin/cluster.go` | [[10 - Installation Flavours]] |

## UI annotations

| Key | On | Values | Effect | Source | Chapter |
|---|---|---|---|---|---|
| `link.argocd.argoproj.io/<id>` | Any managed resource; the Application itself | `URL` or `title\|URL`; the URL must pass `ValidateExternalURL` (http or https) | Adds an external link in the UI; several keys with different `<id>` are allowed. Values that fail URL validation are dropped. On an Application the links join the summary's external URLs | `controller/cache/info.go`, `populateNodeInfo` (link loop); `pkg/apis/application/v1alpha1/types.go`, `ApplicationTree.GetSummary` | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `notice.argocd.argoproj.io/content` | Application | Plain text, truncated at 500 characters | Shows a notice banner on the details page and an icon on the list and tile | `ui/src/app/applications/components/application-notice/notice.ts` | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `notice.argocd.argoproj.io/severity` | Application | `info` (default), `warning`, `critical`; unknown means `info` | Banner colour and default icon | `notice.ts`, `coerceSeverity` | same |
| `notice.argocd.argoproj.io/url` | Application | http or https URL; other schemes dropped | Makes the banner and icon a link | `notice.ts`, `sanitizeURL` | same |
| `notice.argocd.argoproj.io/permanent` | Application | `"true"` (case-insensitive) or anything else for false | Banner cannot be dismissed | `notice.ts`, `coerceBool` | same |
| `notice.argocd.argoproj.io/icon` | Application | One of `fa-info-circle`, `fa-exclamation-triangle`, `fa-exclamation-circle`, `fa-bell`, `fa-wrench`, `fa-clock`, `fa-bullhorn`, `fa-life-ring`, `fa-shield-alt` | Overrides the severity icon; anything else falls back | `notice.ts`, `ICON_ALLOWLIST` | same |
| `notice.argocd.argoproj.io/scope` | Application | `banner`, `icon`, `both` (default) | Where the notice shows | `notice.ts`, `coerceScope` | same |
| `pref.argocd.argoproj.io/default-view` | Application | `tree`, `pods`, `network`, `list` | Default view of the details page | `ui/src/app/shared/models.ts`, `AnnotationDefaultView`; `docs/operator-manual/ui-customization.md` | same |
| `pref.argocd.argoproj.io/default-pod-sort` | Application | `node`, `parentResource`, `topLevelResource` | Default grouping of the Pods view | `models.ts`, `AnnotationDefaultPodSort` | same |

The `notice.*` keys are read only by the browser UI; they have no effect on the API server or the controller.

## Notifications annotations

The prefix comes from notifications-engine (`pkg/subscriptions/annotations.go`, `annotationPrefix = "notifications.argoproj.io"`), at the commit pinned in `argo-cd`'s `go.mod` (`v0.5.1-0.20260503100631-0cff13b8a717`). Argo Rollouts v1.10.2 pins the same commit and uses the same keys on Rollouts.

| Key | On | Values | Effect | Source | Chapter |
|---|---|---|---|---|---|
| `notifications.argoproj.io/subscribe.<trigger>.<service>` | Application, AppProject (Argo CD); Rollout (Argo Rollouts) | `;`-separated recipients; empty value means one empty recipient (for services such as GitHub commit status) | Subscribes the recipients to the trigger through the service | `Annotations.iterate`, `SubscribeAnnotationKey` | [[01 - Notifications]] |
| `notifications.argoproj.io/subscribe.<service>` | Same | Recipients | No trigger: uses `defaultTriggers.<service>` or `defaultTriggers` | `Annotations.iterate`, `GetDestinations` | [[01 - Notifications]] |
| `notifications.argoproj.io/subscriptions` | Same | YAML list of `{trigger: [...], destinations: [{service, recipients}]}` | Several subscriptions in one annotation | `Annotations.iterate` | [[01 - Notifications]] |
| `notified.notifications.argoproj.io` | Application, Rollout; written by the controller | JSON map of state keys to Unix timestamps | The controller's only memory of what it already sent; editing a trigger's `when` text changes the keys | `pkg/controller/state.go` (`NotifiedAnnotationKey`, `StateItemKey`) | [[02 - Notifications Internals and Troubleshooting]] |
| `<trigger>.recipients.argocd-notifications.argoproj.io` | AppProject, Application | Legacy recipients | Pre-2.x argocd-notifications format, still merged | `util/notification/settings/legacy.go`, `GetLegacyDestinations` | [[01 - Notifications]] |

## Helm and Kubernetes annotations Argo CD interprets

| Key | Values | Effect in Argo CD | Read by | Chapter |
|---|---|---|---|---|
| `helm.sh/hook` | CSV; `pre-install`, `pre-upgrade` map to `PreSync`; `post-install`, `post-upgrade` to `PostSync`; `pre-delete`, `post-delete` to Argo CD's `PreDelete`, `PostDelete`; `crd-install` is not a hook | Treated as a hook only when no `argocd.argoproj.io/hook` is present. Any other Helm event (for example `test`) makes a hook with no phase, which is never applied | `gitops-engine/pkg/sync/hook/helm/type.go`, `hook.go`; `controller/hook.go` | [[04 - Helm in Argo CD]], [[06 - Sync Phases, Waves and Hooks]] |
| `helm.sh/hook-weight` | Integer | Sync wave for any object (hook or not) that has no `argocd.argoproj.io/sync-wave` | `gitops-engine/pkg/sync/hook/helm/weight.go`, `Weight`; `syncwaves.Wave` | [[04 - Helm in Argo CD]] |
| `helm.sh/hook-delete-policy` | `before-hook-creation`, `hook-succeeded`, `hook-failed` | Mapped to the Argo CD policies and merged with them | `gitops-engine/pkg/sync/hook/helm/delete_policy.go` | [[04 - Helm in Argo CD]] |
| `helm.sh/resource-policy` | `keep` | Object survives a cascading Application deletion. It is still pruned by a sync | `controller/appcontroller.go`, `shouldBeDeleted`; `util/helm/helm.go`, `ResourcePolicyKeep` | [[04 - Helm in Argo CD]], [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `kubectl.kubernetes.io/last-applied-configuration` | JSON written by client-side apply | The "original" in the default three-way diff; without it the diff is two-way. Excluded from cluster generator parameters | `gitops-engine/pkg/diff/diff.go`, `Diff`, `GetLastAppliedConfigAnnotation` | [[02 - How Diffing Works]] |
| `deployment.kubernetes.io/revision`, `rollout.argoproj.io/revision` | Integer | Shown as the revision of a Deployment, Rollout or their ReplicaSets in the resource tree | `util/resource/revision.go`, `GetRevision` | [[08 - Rollouts with Argo CD]] |

## Finalizers

Finalizers are not annotations, but they use the same names and sit next to them in manifests.

| Finalizer | On | Effect | Source | Chapter |
|---|---|---|---|---|
| `resources-finalizer.argocd.argoproj.io` | Application | Cascading delete: managed resources are deleted (foreground propagation) before the Application goes | `pkg/apis/application/v1alpha1/application_defaults.go`, `ResourcesFinalizerName` | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `resources-finalizer.argocd.argoproj.io/foreground`, `/background` | Application | Same, with the named propagation policy | `ForegroundPropagationPolicyFinalizer`, `BackgroundPropagationPolicyFinalizer` | same |
| `pre-delete-finalizer.argocd.argoproj.io`, `post-delete-finalizer.argocd.argoproj.io` (and `/cleanup`) | Application, added by the controller | Run PreDelete or PostDelete hooks around deletion, then clean them up | `PreDeleteFinalizerName`, `PostDeleteFinalizerName` | same |
| `resources-finalizer.argocd.argoproj.io` | AppProject | Blocks project deletion while Applications reference it | `controller/appcontroller.go`, `finalizeProjectDeletion` | [[01 - AppProjects]] |
| `argocd.argoproj.io/hook-finalizer` | Hook objects, added during sync | Ensures hooks "are deleted only after the sync phase is completed" (code comment); removed when the hook completes. A hook stuck terminating with it means the result was not yet recorded | `gitops-engine/pkg/sync/hook/hook.go`, `HookFinalizer`; `sync_context.go`, `removeHookFinalizer` | [[06 - Sync Phases, Waves and Hooks]] |

## Argo Rollouts (v1.10.2)

| Key | Kind | On | Values | Effect | Source | Chapter |
|---|---|---|---|---|---|---|
| `rollouts-pod-template-hash` | Label | ReplicaSets, their selector and pod template; Service selectors; AnalysisRuns | Pod template hash | Identifies a revision; added to Service selectors to route to one ReplicaSet | `pkg/apis/rollouts/v1alpha1/types.go`, `DefaultRolloutUniqueLabelKey`; `rollout/service.go` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `rollout.argoproj.io/revision` | Annotation | Rollout, ReplicaSets | Integer | Revision number of the rollout sequence | `utils/annotations/annotations.go`, `RevisionAnnotation` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `rollout.argoproj.io/revision-history` | Annotation | ReplicaSets | Revision list | Older revisions a ReplicaSet has served | `RevisionHistoryAnnotation` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `rollout.argoproj.io/desired-replicas` | Annotation | ReplicaSets | Integer | `spec.replicas` when last scaled; detects scaling events | `DesiredReplicasAnnotation` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `rollout.argoproj.io/workload-generation` | Annotation | Rollout with `workloadRef` | Integer | Generation of the referenced Deployment the controller has resolved | `WorkloadGenerationAnnotation` | [[10 - Migrating Deployments to Rollouts]] |
| `rollout.argoproj.io/ephemeral-metadata` | Annotation | ReplicaSets | JSON of the injected pod metadata | Records what `canaryMetadata`, `stableMetadata`, `activeMetadata` or `previewMetadata` injected, so it can be removed | `utils/replicaset/canary.go`, `EphemeralMetadataAnnotation`, `SyncReplicaSetEphemeralPodMetadata` | [[04 - Canary Deployments]], [[03 - Blue-Green Deployments]] |
| `scale-down-deadline` | Annotation | Old ReplicaSets | RFC 3339 time | When the ReplicaSet may be scaled to zero. The FAQ calls it `argo-rollouts.argoproj.io/scale-down-deadline`; the code uses the bare key | `types.go`, `DefaultReplicaSetScaleDownDeadlineAnnotationKey`; `rollout/replicaset.go` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `argo-rollouts.argoproj.io/managed-by-rollouts` | Annotation | Services, Ingresses, VirtualServices the controller patches | Rollout name | Which Rollout manages an object it does not own | `types.go`, `ManagedByRolloutsKey`; `rollout/service.go` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `argo-rollouts.argoproj.io/controller-instance-id` | Label | Rollouts, AnalysisTemplates, Experiments (set by you); AnalysisRuns and Experiments the controller creates | Instance ID | Only the controller with the same `--instance-id` processes the object | `types.go`, `LabelKeyControllerInstanceID` | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `rollout-type` | Label | AnalysisRuns | `Step`, `Background`, `PrePromotion`, `PostPromotion` | How the Rollout created the run | `types.go`, `RolloutTypeLabel`; `utils/analysis/factory.go` | [[06 - Analysis and Metric Providers]], [[03 - Blue-Green Deployments]] |
| `step-index` | Label | Step AnalysisRuns | Step index | Which canary step created the run | `RolloutCanaryStepIndexLabel` | [[06 - Analysis and Metric Providers]] |
| `experiment.argoproj.io/name`, `experiment.argoproj.io/template-name` | Annotation | Experiment ReplicaSets | Experiment and template name | Links a ReplicaSet to its Experiment template | `pkg/apis/rollouts/v1alpha1/experiment_types.go`; `experiments/replicaset.go` | [[07 - Experiments]] |
| `rollouts.argoproj.io/gatewayapi-canary` | Label | HTTPRoutes edited by the Gateway API plugin | `in-progress` (default, configurable with `inProgressLabelKey`, `inProgressLabelValue`, `disableInProgressLabel`) | Marks a route while a canary is running | `rollouts-plugin-trafficrouter-gatewayapi` v0.18.0 `internal/defaults/defaults.go` | [[05 - Traffic Management and Plugins]] |

## Argo Workflows (v4.1.7)

`workflows.argoproj.io` is `WorkflowFullName` in `pkg/apis/workflow/register.go`; every constant below is in `workflow/common/common.go` unless stated.

| Key | Kind | On | Values | Effect | Chapter |
|---|---|---|---|---|---|
| `workflows.argoproj.io/completed` | Label | Workflows, workflow Pods | `"false"`, then `"true"` at any terminal phase (failed too) | The controller stops reconciling a completed Workflow (unless the artifact-GC finalizer is pending) | [[01 - Workflow Concepts and Architecture]] |
| `workflows.argoproj.io/phase` | Label | Workflows | Workflow phase | Filtering by phase; use `phase=Succeeded` to mean success | [[01 - Workflow Concepts and Architecture]], [[05 - Triggers and Trigger Conditions]] |
| `workflows.argoproj.io/workflow` | Label | Pods, WorkflowTaskResults | Workflow name | Associates Pods and results with their Workflow | [[09 - Executors, the Pod Model and Security Context]] |
| `workflows.argoproj.io/controller-instanceid` | Label | Workflows, templates, Pods | Instance ID | A controller with `instanceID` set only sees objects with the same value; without one it only sees objects without the label | [[01 - Workflow Concepts and Architecture]], [[11 - Scaling and Operating Argo Workflows]] |
| `workflows.argoproj.io/component` | Label | Agent Pods | `agent` | Lets a NetworkPolicy target agent Pods | [[02 - Template Types]] |
| `workflows.argoproj.io/on-exit` | Label | Exit-handler Pods | `"true"` | Exit-handler Pods ignore the workflow deadline and are not shut down by `argo stop` | [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]] |
| `workflows.argoproj.io/workflow-template`, `workflows.argoproj.io/cluster-workflow-template` | Label | Workflows | Template name | Set when submitted from a (Cluster)WorkflowTemplate | [[06 - WorkflowTemplates and CronWorkflows]] |
| `workflows.argoproj.io/cron-workflow` | Label | Workflows | CronWorkflow name | Set on Workflows a CronWorkflow starts | [[06 - WorkflowTemplates and CronWorkflows]] |
| `workflows.argoproj.io/scheduled-time` | Annotation | Workflows from a CronWorkflow | RFC 3339 time | Source of `{{workflow.scheduledTime}}` | [[04 - Parameters, Variables and Expressions]] |
| `workflows.argoproj.io/backfill` | Label | Backfill Workflows | CronWorkflow name | Marks backfill runs | [[06 - WorkflowTemplates and CronWorkflows]] |
| `cronworkflows.argoproj.io/completed` | Label | CronWorkflows | `"true"` | Set when `stopStrategy.expression` becomes true | [[06 - WorkflowTemplates and CronWorkflows]] |
| `cronworkflows.argoproj.io/last-used-schedule` | Annotation | CronWorkflows | Schedules | A mismatch with the current schedule skips catch-up (`cron_workflow_types.go`) | [[06 - WorkflowTemplates and CronWorkflows]] |
| `workflows.argoproj.io/workflow-event-binding` | Label | Workflows | Binding name | Set when a WorkflowEventBinding submitted the Workflow | [[10 - The Argo Server]] |
| `workflows.argoproj.io/creator`, `creator-email`, `creator-preferred-username` | Label | Workflows, CronWorkflows and (Cluster)WorkflowTemplates created through the Argo Server or an event binding | Caller identity, label-safe (`@` becomes `.at.`, other characters become `-`) | Who created it (`workflow/creator/creator.go`, `LabelCreator`) | [[10 - The Argo Server]] |
| `workflows.argoproj.io/actor`, `actor-email`, `actor-preferred-username`, `action` | Label | Workflows, CronWorkflows, (Cluster)WorkflowTemplates | Caller identity and the action (for example `Update`, `Retry`, `Suspend`, `Resume`, made label-safe) | Who last changed it and how (`workflow/creator/creator.go`, `LabelActor`) | [[10 - The Argo Server]] |
| `workflows.argoproj.io/rbac-rule` | Annotation | ServiceAccounts in the SSO namespace (the server's namespace), or in a tenant namespace with `SSO_DELEGATE_RBAC_TO_NAMESPACE=true` | expr expression over the token claims | Argo Server SSO RBAC: the first matching ServiceAccount is used | [[10 - The Argo Server]] |
| `workflows.argoproj.io/rbac-rule-precedence` | Annotation | Same | Integer, default 0, higher wins | Order in which rules are evaluated | [[10 - The Argo Server]] |
| `workflows.argoproj.io/service-account-token.name` | Annotation | ServiceAccounts | Secret name | Names the token Secret when it is not `<sa>.service-account-token` | [[09 - Executors, the Pod Model and Security Context]] |
| `workflows.argoproj.io/node-id`, `node-name` | Annotation | Workflow Pods | Node ID and name | Links a Pod to its node | [[09 - Executors, the Pod Model and Security Context]] |
| `workflows.argoproj.io/kill-cmd-<container>` | Annotation | Workflow Pods | JSON command array, for example `["pilot-agent", "request", "POST", "quitquitquit"]` | Command the controller execs to stop that sidecar instead of a signal (`workflow/signal/signal.go`) | [[09 - Executors, the Pod Model and Security Context]] |
| `workflows.argoproj.io/pod-gc-strategy` | Annotation | Workflow Pods | Pod GC strategy | Pod garbage-collection decision (a malformed value crashed controllers before the GHSA-5jv8-h7qh-rf5p fix) | [[11 - Scaling and Operating Argo Workflows]] |
| `workflows.argoproj.io/report-outputs-completed` | Label | WorkflowTaskResults | `"false"`, then `"true"` | Whether a node has reported all its outputs | [[09 - Executors, the Pod Model and Security Context]] |
| `workflows.argoproj.io/workflow-archiving-status` | Label | Workflows | empty, `Pending`, `Archived`, `Persisted` | Archive queue; stuck `Pending` points at the database | [[11 - Scaling and Operating Argo Workflows]] |
| `workflows.argoproj.io/configmap-type` | Label | ConfigMaps | `Parameter`, `Cache`, `ExecutorPlugin` | The controller only watches labelled ConfigMaps; the value must match the use | [[04 - Parameters, Variables and Expressions]], [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]], [[02 - Template Types]] |
| `workflows.argoproj.io/default-artifact-repository` | Annotation | Artifact repository ConfigMap | Key name | Key used when `artifactRepositoryRef.key` is empty (`workflow/artifactrepositories/artifactrepositories.go`) | [[05 - Artifacts and Artifact Repositories]] |
| `workflows.argoproj.io/parallelism-limit` | Label | Namespaces | Integer | Overrides the per-namespace parallelism limit | [[08 - Synchronization, Parallelism and Workflow Restrictions]] |
| `workflows.argoproj.io/artifact-gc` | Finalizer | Workflows | | Added when any artifact has a GC strategy other than `Never`; blocks deletion until GC finishes (`FinalizerArtifactGC`) | [[05 - Artifacts and Artifact Repositories]] |
| `kubectl.kubernetes.io/default-container` | Annotation | Workflow Pods | `main` | `kubectl logs` and `exec` default to `main` | [[09 - Executors, the Pod Model and Security Context]] |

## Argo Events (v1.9.11)

| Key | Kind | On | Values | Effect | Source | Chapter |
|---|---|---|---|---|---|---|
| `events.argoproj.io/leader-election` | Annotation | EventSource, Sensor | `k8s` | Passed to the Pod as the leader-election setting; `k8s` uses a Kubernetes Lease instead of the EventBus (a Kafka bus always uses the Lease) | `pkg/apis/events/v1alpha1/const.go`, `AnnotationLeaderElection`; `pkg/reconciler/sensor/resource.go`; `pkg/shared/leaderelection/leaderelection.go`, `NewElector` | [[07 - Argo Events HA, DR and Operations]], [[06 - Argo Events Security and Service Accounts]] |
| `events.argoproj.io/sensor`, `events.argoproj.io/trigger`, `events.argoproj.io/action-timestamp` | Label | Objects created by a `k8s` trigger (`create`) and Workflows submitted by an Argo Workflow trigger | Sensor name, trigger name, Unix milliseconds | Find what a Sensor created | `pkg/sensors/triggers/standard-k8s/standard-k8s.go`; `pkg/sensors/triggers/argo-workflow/argo-workflow.go` | [[05 - Triggers and Trigger Conditions]] |
| `controller` | Label | Generated Deployments and Pods | `eventsource-controller`, `sensor-controller`, `eventbus-controller` | Which controller created the workload | `pkg/reconciler/eventsource/controller.go`, `sensor/controller.go`, `eventbus/installer/installer.go` | [[01 - Event-Driven Architecture with Argo Events]] |
| `eventsource-name`, `sensor-name`, `eventbus-name`, `owner-name` | Label | Same | Owning object name | Select the Pods, for example for your own Service in front of a webhook EventSource | `const.go` (`LabelEventSourceName`, `LabelSensorName`, `LabelOwnerName`); `installer.go` | [[03 - EventSources and Webhook Authentication]] |
| `resource-spec-hash` | Annotation | Generated Deployments | Hash | The Deployment is updated only when the hash changes | `const.go`, `AnnotationResourceSpecHash` | [[01 - Event-Driven Architecture with Argo Events]] |

## Where the code differs from the annotations page

| Docs say (`annotations-and-labels.md` at v3.6.3) | Code says | Source |
|---|---|---|
| `secret-type` values are `cluster`, `repository`, `repo-creds`, `scm-creds` | Also `repository-write` and `repo-write-creds` | `common/common.go`, `LabelValueSecretTypeRepositoryWrite`, `LabelValueSecretTypeRepoCredsWrite` |
| `compare-options` targets "any" | `IgnoreExtraneous` is read from resources; `ServerSideDiff` and `IncludeMutationWebhook` only from the Application | `controller/state.go` |
| `refresh` targets Application | It is also written on cluster Secrets as an RFC 3339 timestamp | `util/db/cluster.go` |
| `managed-by`, `hook-finalizer`, `helm.sh/*` and the finalizers are not listed | They exist and change behaviour as described above | see rows |
| `hook` values link to the sync waves page | `Skip` only skips when it is the only value; Argo CD hook values override `helm.sh/hook` completely | `gitops-engine/pkg/sync/hook/hook.go` |

## Sources

- `argo-cd` v3.6.3: `common/common.go`; `pkg/apis/application/v1alpha1/application_annotations.go`, `application_defaults.go`, `types.go` (`IsRefreshRequested`, `IsHydrateRequested`, `IsDeletionConfirmed`), `applicationset_types.go`
- `argo-cd` v3.6.3: `gitops-engine/pkg/sync/common/types.go`, `gitops-engine/pkg/sync/hook/hook.go`, `delete_policy.go`, `hook/helm/*.go`, `gitops-engine/pkg/sync/syncwaves/waves.go`, `gitops-engine/pkg/sync/sync_context.go`, `gitops-engine/pkg/sync/resource/annotations.go`, `gitops-engine/pkg/diff/diff.go`, `gitops-engine/pkg/health/health_pod.go`
- `argo-cd` v3.6.3: `controller/appcontroller.go`, `controller/state.go`, `controller/sync.go`, `controller/hook.go`, `controller/health.go`, `controller/hydrator_dependencies.go`, `controller/clusterinfoupdater.go`, `controller/cache/cache.go`, `controller/cache/info.go`, `controller/sharding/cache.go`
- `argo-cd` v3.6.3: `util/argo/resource_tracking.go`, `util/argo/argo.go`, `util/argo/diff/ignore.go`, `util/app/path/path.go`, `util/settings/settings.go`, `util/settings/cluster_informer.go`, `util/db/secrets.go`, `util/db/cluster.go`, `util/db/repository_secrets.go`, `util/kube/kube.go`, `util/helm/helm.go`, `util/resource/revision.go`, `util/notification/settings/legacy.go`
- `argo-cd` v3.6.3: `applicationset/webhook/webhook.go`, `applicationset/controllers/applicationset_controller.go`, `applicationset/generators/cluster.go`, `applicationset/utils/kubernetes.go`; `server/deeplinks/deeplinks.go`; `cmd/argocd/commands/app.go`, `cmd/argocd/commands/headless/headless.go`
- `argo-cd` v3.6.3: `ui/src/app/applications/components/application-notice/notice.ts`, `ui/src/app/shared/models.ts`
- `argo-cd` v3.6.3 docs: `docs/user-guide/annotations-and-labels.md`, `docs/user-guide/application-notice.md`, `docs/operator-manual/ui-customization.md`, `docs/operator-manual/feature-maturity.md`, `docs/operator-manual/applicationset/Generators-Git.md`, `docs/operator-manual/declarative-setup.md`
- notifications-engine at commit `0cff13b8a717` (pinned by `argo-cd` and `argo-rollouts` `go.mod`): `pkg/subscriptions/annotations.go`, `pkg/controller/state.go`
- `argo-rollouts` v1.10.2: `pkg/apis/rollouts/v1alpha1/types.go`, `experiment_types.go`, `utils/annotations/annotations.go`, `utils/replicaset/canary.go`, `utils/analysis/factory.go`, `rollout/replicaset.go`, `rollout/service.go`, `experiments/replicaset.go`
- `rollouts-plugin-trafficrouter-gatewayapi` v0.18.0: `internal/defaults/defaults.go`
- `argo-workflows` v4.1.7: `workflow/common/common.go`, `pkg/apis/workflow/register.go`, `pkg/apis/workflow/v1alpha1/cron_workflow_types.go`, `workflow/artifactrepositories/artifactrepositories.go`
- `argo-events` v1.9.11: `pkg/apis/events/v1alpha1/const.go`, `pkg/reconciler/eventsource/controller.go`, `pkg/reconciler/sensor/controller.go`, `pkg/reconciler/sensor/resource.go`, `pkg/reconciler/eventbus/installer/installer.go`, `pkg/shared/leaderelection/leaderelection.go`, `pkg/sensors/triggers/standard-k8s/standard-k8s.go`, `pkg/sensors/triggers/argo-workflow/argo-workflow.go`; `docs/sensors/ha.md`, `docs/eventsources/ha.md`

**Next:** [[05 - Argo CD Metrics Reference]]
