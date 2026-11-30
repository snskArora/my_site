#argocd #reference #manifests #multi-tenancy

# Application and AppProject field reference

> [!abstract] What you will learn
> - Every field of `Application.spec` and `AppProject.spec` at v3.6.3, with its Go type, its default and what it does.
> - Which fields the custom resource definition (CRD, the schema Kubernetes validates the object against) requires, and which defaults are applied in code instead of in the schema.
> - How `source`, `sources` and `sourceHydrator` decide which one wins.
> - The nested types: Helm, Kustomize, directory, Jsonnet and plugin options, sync policy and retry, ignore rules, sync windows, project roles and source integrity.
> - The fields of the top-level `operation` that starts a sync.
> - Which fields are Beta, and which are deprecated or have no effect.

This page is for lookup. Field names, types and doc text come from `pkg/apis/application/v1alpha1/types.go`, `app_project_types.go` and `source_integrity.go` at v3.6.3; "required" comes from the generated CRDs in `manifests/crds/`; defaults come from the code that reads the field, cited per row. Every row links the chapter that explains the behaviour.

Conventions:

- **Req** marks a field the CRD lists as required. Everything else is optional.
- A Go pointer (`*bool`, `*int64`) means "unset" is distinct from the zero value; the default column says what unset means.
- `[]T` is a list, `map[string]string` a string map. `IntOrString` accepts a number or a string.

## Application

`Application` has `metadata`, `spec`, `status` and an optional top-level `operation`. The short names are `app` and `apps`.

### spec

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `destination` **Req** | `ApplicationDestination` | none | Target cluster and namespace (below) | [[02 - The Application Resource End to End]] |
| `project` **Req** | string | `""` is treated as `default` (`ApplicationSpec.GetProject`) | AppProject this Application belongs to | [[01 - AppProjects]] |
| `source` | `ApplicationSource` | none | A single source of manifests (below) | [[01 - Application Sources and Tool Detection]] |
| `sources` | `[]ApplicationSource` | none | Several sources merged into one Application | [[06 - Multiple Sources]] |
| `sourceHydrator` (**Beta**) | `SourceHydrator` | none | Render a dry source, commit the result to Git, sync from there (below) | [[09 - The Source Hydrator]] |
| `syncPolicy` | `SyncPolicy` | none: manual sync only | Automated sync, sync options, retry, managed namespace metadata (below) | [[07 - Automated Sync, Self-Heal and Prune]] |
| `ignoreDifferences` | `[]ResourceIgnoreDifferences` | none | Fields to ignore when diffing (below) | [[03 - Diff Customization and ignoreDifferences]] |
| `info` | `[]Info` (`name` **Req**, `value` **Req**) | none | "URLs, email addresses, and plain text" shown in the UI | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `revisionHistoryLimit` | `*int64` | `10` (`RevisionHistoryLimit`, `application_defaults.go`) | Entries kept in `status.history`, used for `argocd app rollback`; `0` keeps none | [[02 - The Application Resource End to End]] |

**Which source wins.** `GetSource` and `GetSources` (`types.go`) use `sourceHydrator` if it is set; otherwise `sources` if it is non-empty (`HasMultipleSources` is `SourceHydrator == nil && len(Sources) > 0`); otherwise `source`. The losing fields are ignored, not rejected.

### spec.source (ApplicationSource)

The same type is used for every entry of `spec.sources`.

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `repoURL` **Req** | string | none | Git URL, Helm repository URL, or OCI reference | [[01 - Application Sources and Tool Detection]], [[05 - OCI Sources]] |
| `path` | string | `""` | Directory inside a Git or OCI source | [[01 - Application Sources and Tool Detection]] |
| `targetRevision` | string | `""` = `HEAD` for Git | Git branch, tag, commit or semver constraint; Helm chart version or constraint | [[01 - Application Sources and Tool Detection]], [[04 - Helm in Argo CD]] |
| `chart` | string | `""` | Helm chart name; "must be specified for applications sourced from a Helm repo" | [[04 - Helm in Argo CD]] |
| `tagPrefix` | string | `""` | Filter Git tags by this prefix before evaluating `targetRevision` as a semver constraint; the prefix is stripped for comparison and re-added | [[01 - Application Sources and Tool Detection]] |
| `ref` | string | `""` | Name other sources use to reference this source's files (`$<ref>/...`); "will not be used if used with a `source` tag" | [[06 - Multiple Sources]] |
| `name` | string | `""` | Display name of the source, used by `--source-name` in multi-source apps | [[06 - Multiple Sources]] |
| `helm` | `ApplicationSourceHelm` | none | Helm options (below) | [[04 - Helm in Argo CD]] |
| `kustomize` | `ApplicationSourceKustomize` | none | Kustomize options (below) | [[03 - Kustomize in Argo CD]] |
| `directory` | `ApplicationSourceDirectory` | none | Plain-directory and Jsonnet options (below) | [[02 - Directories and Jsonnet]] |
| `plugin` | `ApplicationSourcePlugin` | none | Config management plugin options (below) | [[07 - Config Management Plugins]] |

### spec.source.helm

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `valueFiles` | `[]string` | none | Values files passed to `helm template --values`, in order | [[04 - Helm in Argo CD]] |
| `ignoreMissingValueFiles` | bool | `false` | Skip value files that do not exist instead of failing | [[04 - Helm in Argo CD]] |
| `values` | string | `""` | Inline values as a YAML string | [[04 - Helm in Argo CD]] |
| `valuesObject` | `RawExtension` (object) | none | Inline values as an object; "takes precedence over Values" (they are not merged) | [[04 - Helm in Argo CD]] |
| `parameters` | `[]HelmParameter`: `name`, `value`, `forceString` (bool) | none | `--set` (or `--set-string` with `forceString: true`) | [[04 - Helm in Argo CD]] |
| `fileParameters` | `[]HelmFileParameter`: `name`, `path` | none | `--set-file` | [[04 - Helm in Argo CD]] |
| `releaseName` | string | the Application name (`templateOpts.Name = q.AppName`, `reposerver/repository/repository.go`) | Helm release name | [[04 - Helm in Argo CD]] |
| `namespace` | string | `spec.destination.namespace` | Namespace passed to `helm template` | [[04 - Helm in Argo CD]] |
| `kubeVersion` | string | the destination cluster's version | `--kube-version` | [[04 - Helm in Argo CD]] |
| `apiVersions` | `[]string` (`[group/]version/kind`) | the destination cluster's APIs | `--api-versions` | [[04 - Helm in Argo CD]] |
| `passCredentials` | bool | `false` | Helm's `--pass-credentials`: send repository credentials to all domains | [[04 - Helm in Argo CD]] |
| `skipCrds` | bool | `false` | Helm's `--skip-crds` | [[04 - Helm in Argo CD]] |
| `skipTests` | bool | `false` | Helm's `--skip-tests` | [[04 - Helm in Argo CD]] |
| `skipSchemaValidation` | bool | `false` | Helm's `--skip-schema-validation` | [[04 - Helm in Argo CD]] |
| `version` | string | `""` | Kept for backward compatibility: `NewCmd` (`util/helm/cmd.go`) accepts `""`, `v3` and `v4`, runs the one bundled Helm binary for all three, and rejects anything else | [[04 - Helm in Argo CD]] |

> [!warning] `helm.version` doc text is stale
> The field's doc comment says `("3")`, but `NewCmd` accepts only `""`, `v3` and `v4`; the bare value `3` fails with `helm version '3' is not supported`. Leave the field empty.

### spec.source.kustomize

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `namePrefix`, `nameSuffix` | string | `""` | Override `namePrefix`/`nameSuffix` of the kustomization | [[03 - Kustomize in Argo CD]] |
| `images` | `[]string` in the form `[old_image_name=]<image_name>:<image_tag>` | none | Image overrides (`kustomize edit set image`) | [[03 - Kustomize in Argo CD]] |
| `replicas` | `[]KustomizeReplica`: `name` **Req**, `count` **Req** (`IntOrString`) | none | Replica overrides for Deployments and StatefulSets | [[03 - Kustomize in Argo CD]] |
| `patches` | `[]KustomizePatch`: `path`, `patch`, `target`, `options` (`map[string]bool`) | none | Kustomize patches; `target` selects by `group`, `version`, `kind`, `name`, `namespace`, `labelSelector`, `annotationSelector` | [[03 - Kustomize in Argo CD]] |
| `components` | `[]string` | none | Components added to the kustomization before building | [[03 - Kustomize in Argo CD]] |
| `ignoreMissingComponents` | bool | `false` | Skip components that do not exist instead of failing | [[03 - Kustomize in Argo CD]] |
| `commonLabels` | `map[string]string` | none | Labels added to every rendered object | [[03 - Kustomize in Argo CD]] |
| `forceCommonLabels` | bool | `false` | Force the labels even where they exist | [[03 - Kustomize in Argo CD]] |
| `labelWithoutSelector` | bool | `false` | Do not add the common labels to selectors | [[03 - Kustomize in Argo CD]] |
| `labelIncludeTemplates` | bool | `false` | Add the common labels to pod templates (with `labelWithoutSelector`) | [[03 - Kustomize in Argo CD]] |
| `commonAnnotations` | `map[string]string` | none | Annotations added to every rendered object | [[03 - Kustomize in Argo CD]] |
| `forceCommonAnnotations` | bool | `false` | Force the annotations even where they exist | [[03 - Kustomize in Argo CD]] |
| `commonAnnotationsEnvsubst` | bool | `false` | Substitute build environment variables in annotation values | [[03 - Kustomize in Argo CD]] |
| `namespace` | string | `""` | Namespace Kustomize sets on all resources | [[03 - Kustomize in Argo CD]] |
| `version` | string | `""` = the bundled binary | Kustomize version; must be registered in `argocd-cm` as `kustomize.version.<v>` or `kustomize.path.<v>`, else `kustomize version <v> is not registered` (`GetKustomizeBinaryPath`, `util/settings/settings.go`) | [[03 - Kustomize in Argo CD]] |
| `kubeVersion`, `apiVersions` | string, `[]string` | the destination cluster's values | Passed to Helm when Kustomize inflates Helm charts | [[03 - Kustomize in Argo CD]] |

### spec.source.directory

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `recurse` | bool | `false` | Scan subdirectories | [[02 - Directories and Jsonnet]] |
| `include` | string (glob) | `""` = no include filter | Only files matching the glob are used | [[02 - Directories and Jsonnet]] |
| `exclude` | string (glob) | `""` = no exclude filter | Files matching the glob are skipped | [[02 - Directories and Jsonnet]] |
| `disableExtensionFilter` | bool | `false`: only `.yaml`, `.yml`, `.json`, `.jsonnet` are considered | Let `include`/`exclude` match files with other extensions | [[02 - Directories and Jsonnet]] |
| `jsonnet.extVars` | `[]JsonnetVar`: `name` **Req**, `value` **Req**, `code` (bool) | none | Jsonnet external variables; `code: true` evaluates the value as code | [[02 - Directories and Jsonnet]] |
| `jsonnet.tlas` | `[]JsonnetVar` | none | Jsonnet top-level arguments | [[02 - Directories and Jsonnet]] |
| `jsonnet.libs` | `[]string` | none | Extra library search directories | [[02 - Directories and Jsonnet]] |

### spec.source.plugin

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `name` | string | `""` = plugin discovery decides | Name of the config management plugin; a plugin that declares a version is addressed as `<name>-<version>` (`PluginConfig.Address`, `cmpserver/plugin/config.go`) | [[07 - Config Management Plugins]] |
| `env` | `[]EnvEntry`: `name` **Req**, `value` **Req** | none | Passed to the plugin as `ARGOCD_ENV_<name>` (`reposerver/repository/repository.go`) | [[07 - Config Management Plugins]] |
| `parameters` | `[]ApplicationSourcePluginParameter`: `name`, and one of `string`, `map`, `array` | none | Passed as JSON in `ARGOCD_APP_PARAMETERS` and as `PARAM_<NAME>` variables (`ApplicationSourcePluginParameters.Environ`, `types.go`) | [[07 - Config Management Plugins]] |

### spec.destination

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `server` | string | `""` | API server URL of the target cluster, for example `https://kubernetes.default.svc`. "This must be set if Name is not set" | [[02 - The Application Resource End to End]] |
| `name` | string | `""` | Registered cluster name. Setting both `server` and `name` fails with `application destination can't have both name and server defined` (`util/argo/argo.go`) | [[01 - Cluster Management and Credentials]] |
| `namespace` | string | `""` | Namespace for namespaced resources that do not set `metadata.namespace` | [[02 - The Application Resource End to End]] |

### spec.syncPolicy

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `automated` | `SyncPolicyAutomated` | none = no auto-sync | Presence turns on automated sync | [[07 - Automated Sync, Self-Heal and Prune]] |
| `automated.enabled` | `*bool` | unset counts as enabled (`SyncPolicy.IsAutomatedSyncEnabled`) | Explicit switch; `false` keeps the block but turns auto-sync off | [[07 - Automated Sync, Self-Heal and Prune]] |
| `automated.prune` | `*bool` | `false` | Auto-sync may delete resources no longer in the source | [[07 - Automated Sync, Self-Heal and Prune]] |
| `automated.selfHeal` | `*bool` | `false` | Auto-sync also reverts live drift | [[07 - Automated Sync, Self-Heal and Prune]] |
| `automated.allowEmpty` | `*bool` | `false` | Allow an auto-sync that would leave zero resources | [[07 - Automated Sync, Self-Heal and Prune]] |
| `syncOptions` | `[]string` | none | Application-wide options such as `CreateNamespace=true`, `ServerSideApply=true`, `PruneLast=true`, `ApplyOutOfSyncOnly=true`, `RespectIgnoreDifferences=true`, `FailOnSharedResource=true`, `PrunePropagationPolicy=...`, `Replace=true`, `Validate=false`; matched as exact strings | [[05 - Sync Options]] |
| `retry.limit` | int64 | `0` = no retries; negative = unlimited (`processRequestedAppOperation`, `controller/appcontroller.go`) | Retries of a failed sync | [[07 - Automated Sync, Self-Heal and Prune]] |
| `retry.backoff.duration` | string | `5s` (`DefaultSyncRetryDuration`) | First wait; a bare number is seconds | [[07 - Automated Sync, Self-Heal and Prune]] |
| `retry.backoff.factor` | `*int64` | `2` (`DefaultSyncRetryFactor`) | Multiplier per retry: wait = `duration * factor^retryCount` (`RetryStrategy.NextRetryAt`) | [[07 - Automated Sync, Self-Heal and Prune]] |
| `retry.backoff.maxDuration` | string | `3m` (`DefaultSyncRetryMaxDuration`) | Cap on the wait | [[07 - Automated Sync, Self-Heal and Prune]] |
| `retry.refresh` | bool | `false` | Retry with the latest revision instead of the original | [[07 - Automated Sync, Self-Heal and Prune]] |
| `managedNamespaceMetadata.labels`, `.annotations` | `map[string]string` | none | Metadata applied to the destination namespace when `CreateNamespace=true` | [[05 - Sync Options]] |

### spec.ignoreDifferences[]

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `kind` **Req** | string | none | Kind to match | [[03 - Diff Customization and ignoreDifferences]] |
| `group` | string | `""` (core group) | API group to match | [[03 - Diff Customization and ignoreDifferences]] |
| `name`, `namespace` | string | `""` = any | Narrow to one object | [[03 - Diff Customization and ignoreDifferences]] |
| `jsonPointers` | `[]string` | none | RFC 6902 JSON Pointer paths to ignore (JSON Pointer: a `/`-separated path into a JSON document) | [[03 - Diff Customization and ignoreDifferences]] |
| `jqPathExpressions` | `[]string` | none | jq path expressions to ignore | [[03 - Diff Customization and ignoreDifferences]] |
| `managedFieldsManagers` | `[]string` | none | Field managers whose changes "take precedence over the desired state" and are not shown in diffs | [[03 - Diff Customization and ignoreDifferences]] |

### spec.sourceHydrator (Beta)

The Source Hydrator is Beta at v3.6.3 (`docs/operator-manual/feature-maturity.md`) and must be turned on with `hydrator.enabled` ([[03 - Configuration Keys Reference]]).

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `drySource` **Req** | `DrySource` | none | Where the unrendered ("don't repeat yourself") manifests live | [[09 - The Source Hydrator]] |
| `drySource.repoURL` **Req**, `.targetRevision` **Req**, `.path` **Req** | string | none | Git repository, revision and directory of the dry source | [[09 - The Source Hydrator]] |
| `drySource.helm`, `.kustomize`, `.directory`, `.plugin` | as in `spec.source` | none | Rendering options for the dry source | [[09 - The Source Hydrator]] |
| `syncSource` **Req** | `SyncSource` | none | Where rendered manifests are committed and synced from | [[09 - The Source Hydrator]] |
| `syncSource.targetBranch` **Req** | string | none | Branch to sync from; also the commit branch when `hydrateTo` is unset | [[09 - The Source Hydrator]] |
| `syncSource.path` **Req** | string, `minLength: 1`, pattern `^.{2,}\|[^./]$` | none | Directory for rendered manifests; must not be the repository root | [[09 - The Source Hydrator]] |
| `syncSource.repoURL` | string | `drySource.repoURL` | Repository for rendered manifests | [[09 - The Source Hydrator]] |
| `hydrateTo.targetBranch` **Req** (if `hydrateTo` is set) | string | none | Staging branch to commit to instead; something else must move the result to `syncSource.targetBranch` | [[09 - The Source Hydrator]] |

### operation

Writing `operation` starts an operation; the controller clears it when the operation finishes. The API server, the CLI and automated sync all write it ([[01 - Refresh, Hard Refresh and Sync]]).

| Field | Type | Meaning | Chapter |
|---|---|---|---|
| `sync.revision`, `sync.revisions` | string, `[]string` | Revision to sync to (per source for multi-source); empty uses the spec | [[01 - Refresh, Hard Refresh and Sync]] |
| `sync.prune` | bool | Delete extraneous resources in this operation | [[07 - Automated Sync, Self-Heal and Prune]] |
| `sync.dryRun` | bool | Dry-run only | [[01 - Refresh, Hard Refresh and Sync]] |
| `sync.syncStrategy.apply.force`, `sync.syncStrategy.hook.force` | bool | `hook` "is the default strategy"; hooks are skipped with `apply` or when `sync.resources` is set (`WithOperationSettings` call in `controller/sync.go`); `force` adds `--force` | [[06 - Sync Phases, Waves and Hooks]] |
| `sync.resources[]` | `group`, `kind` **Req**, `name` **Req**, `namespace` | Selective sync: only these resources, without hooks | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `sync.syncOptions` | `[]string` | Per-operation options; replace the spec's list when set | [[05 - Sync Options]] |
| `sync.source`, `sync.sources` | `ApplicationSource`, `[]ApplicationSource` | Source override, set by rollback | [[07 - Automated Sync, Self-Heal and Prune]] |
| `sync.manifests` | `[]string` | Local manifests (`argocd app sync --local`) | [[01 - Refresh, Hard Refresh and Sync]] |
| `sync.autoHealAttemptsCount` | int64 | Self-heal attempts so far, used for the self-heal backoff | [[07 - Automated Sync, Self-Heal and Prune]] |
| `initiatedBy.username`, `initiatedBy.automated` | string, bool | Who started the operation | [[02 - The Application Resource End to End]] |
| `info[]` | `name`, `value` | Free-form information (`argocd app sync --info`) | [[02 - The Application Resource End to End]] |
| `retry` | `RetryStrategy` | Retry policy for this operation (same fields as `syncPolicy.retry`) | [[07 - Automated Sync, Self-Heal and Prune]] |

`status` (sync and health status, `operationState`, `history`, `resources`, `conditions`, `sourceHydrator`, `summary`, `reconciledAt`, `controllerNamespace`) is written by the controller and explained in [[02 - The Application Resource End to End]].

## AppProject

`AppProject` objects are read only from the Argo CD namespace. The short names are `appproj` and `appprojs`.

### spec

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `description` | string, `maxLength: 255` | `""` | Free text | [[01 - AppProjects]] |
| `sourceRepos` | `[]string` (globs, `!` prefix denies) | none = no source allowed | Repository URLs Applications may use | [[01 - AppProjects]] |
| `destinations` | `[]ApplicationDestination`: `server` or `name`, `namespace` (globs, `!` prefix denies) | none = no destination allowed | Clusters and namespaces Applications may target | [[01 - AppProjects]] |
| `permitOnlyProjectScopedClusters` | bool | `false` | Destinations must also be clusters scoped to this project | [[01 - AppProjects]] |
| `clusterResourceWhitelist` | `[]ClusterResourceRestrictionItem`: `group` **Req**, `kind` **Req**, `name` (glob) | none = no cluster-scoped kind allowed | Cluster-scoped kinds that may be deployed; without `name`, all objects of the kind | [[01 - AppProjects]] |
| `clusterResourceBlacklist` | `[]ClusterResourceRestrictionItem` | none | Cluster-scoped kinds that may not be deployed | [[01 - AppProjects]] |
| `namespaceResourceWhitelist` | `[]GroupKind`: `group` **Req**, `kind` **Req** | absent = every namespaced kind; present but empty = none (`IsGroupKindNamePermitted`, `app_project_types.go`) | Namespaced kinds that may be deployed | [[01 - AppProjects]] |
| `namespaceResourceBlacklist` | `[]GroupKind` | none | Namespaced kinds that may not be deployed | [[01 - AppProjects]] |
| `sourceNamespaces` | `[]string` (globs, or a regular expression wrapped in `/`; `IsAppNamespacePermitted`) | none = only the Argo CD namespace | Namespaces where this project's Applications may live | [[05 - Applications in Any Namespace]] |
| `roles` | `[]ProjectRole` (below) | none | Project roles with policies, SSO groups and tokens | [[01 - AppProjects]], [[02 - The RBAC Model and Policy Language]] |
| `syncWindows` | `[]InlineSyncWindow` (below) | none = sync any time | Time windows that allow or deny syncs | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `orphanedResources` | `OrphanedResourcesMonitorSettings` | none = monitoring off (`proj.Spec.OrphanedResources != nil`, `controller/appcontroller.go`) | Orphaned resource monitoring (below) | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `destinationServiceAccounts` (**Beta**) | `[]ApplicationDestinationServiceAccount` (below) | none | Service account to impersonate per destination during sync | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `sourceIntegrity` | `SourceIntegrity` (below) | none | Signature verification policies for Git sources | [[02 - Supply Chain and Source Integrity]] |
| `signatureKeys` | `[]SignatureKey`: `keyID` **Req** | none | Deprecated: "Use SourceIntegrity instead. SignatureKeys will be removed with the next major version" | [[02 - Supply Chain and Source Integrity]] |

### spec.roles[]

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `name` **Req** | string | none | Role name; subjects are `proj:<project>:<name>` | [[02 - The RBAC Model and Policy Language]] |
| `description` | string | `""` | Free text | [[01 - AppProjects]] |
| `policies` | `[]string` | none | Casbin policy lines scoped to this project (Casbin: the access-control library Argo CD's RBAC is built on) | [[02 - The RBAC Model and Policy Language]] |
| `groups` | `[]string` | none | OIDC group claims bound to the role | [[04 - SSO in Argo CD]] |
| `jwtTokens` | `[]JWTToken`: `iat` **Req** (int64), `exp` (int64), `id` | none | Tokens issued for the role; kept in sync with `status.jwtTokensByRole` by the API server | [[03 - Local Users, Accounts and API Tokens]] |

### spec.syncWindows[]

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `kind` | string | none; must be `allow` or `deny` (`InlineSyncWindow.Validate`) | Whether the window allows or blocks syncs | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `schedule` | string (five-field cron) | none | When the window starts | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `duration` | string (Go duration, for example `1h`) | none | How long the window stays open | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `applications`, `namespaces`, `clusters` | `[]string` (globs) | none | Which Applications the window applies to | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `andOperator` | bool | `false` = OR | Require all of `applications`, `namespaces`, `clusters` to match (CLI `--use-and-operator`) | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `manualSync` | bool | `false` | Allow manual syncs when they would otherwise be blocked | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `syncOverrun` | bool | `false` | Let a sync that started before a deny window (or during an allow window) keep running past the boundary | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `timeZone` | string (IANA name) | `UTC`; an invalid name also falls back to `UTC` with a warning | Time zone of `schedule` | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `description` | string, at most 255 characters (`Validate`) | `""` | Free text, for example a ticket number | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |

### spec.orphanedResources

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `warn` | `*bool` | `false` (`IsWarn`) | Add an `OrphanedResourceWarning` condition to Applications with orphans | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `ignore[]` | `group`, `kind`, `name` | none | Resources excluded from orphan monitoring | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |

### spec.destinationServiceAccounts[] (Beta)

Service Account Impersonation is Beta and also needs `application.sync.impersonation.enabled: "true"` in `argocd-cm` ([[03 - Configuration Keys Reference]]).

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `server` **Req** | string | none | Destination API server URL (glob) | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `namespace` | string | `""` | Destination namespace (glob) | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `defaultServiceAccount` **Req** | string | none | Service account to impersonate; a bare name lives in the destination namespace (or the Application's namespace if that is empty), `namespace:name` names another (`DeriveServiceAccountToImpersonate`, `util/settings/impersonation.go`) | [[06 - Sync Impersonation and Multi-Tenant Designs]] |

### spec.sourceIntegrity

| Field | Type | Default | Meaning | Chapter |
|---|---|---|---|---|
| `git` **Req** | `SourceIntegrityGit` | none | Git policies | [[02 - Supply Chain and Source Integrity]] |
| `git.policies[]` **Req** | `SourceIntegrityGitPolicy` | none | One policy per set of repositories | [[02 - Supply Chain and Source Integrity]] |
| `git.policies[].repos[].url` **Req** | string (glob) | none | Repositories the policy applies to | [[02 - Supply Chain and Source Integrity]] |
| `git.policies[].gpg.mode` **Req** | string: `none`, `head` or `strict` | none | `none` verifies nothing; `head` verifies the target revision (commit or annotated tag); `strict` verifies all ancestry back to `git init` or seal commits (`source_integrity.go`) | [[02 - Supply Chain and Source Integrity]] |
| `git.policies[].gpg.keys` **Req** | `[]string` | none | Trusted key IDs; the keys must be in the repo server keyring. The whole check is off when `ARGOCD_GPG_ENABLED=false` | [[02 - Supply Chain and Source Integrity]] |

### status

| Field | Type | Meaning | Chapter |
|---|---|---|---|
| `status.jwtTokensByRole` | `map[string]JWTTokens` | Issued-at, expiry and ID of every token per role | [[03 - Local Users, Accounts and API Tokens]] |

## Sources

- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSpec`, `ApplicationSource`, `ApplicationSourceHelm`, `ApplicationSourceKustomize`, `KustomizeImage`, `KustomizePatch`, `ApplicationSourceDirectory`, `ApplicationSourceJsonnet`, `ApplicationSourcePlugin`, `ApplicationSourcePluginParameters.Environ`, `ApplicationDestination`, `SyncPolicy`, `SyncPolicy.IsAutomatedSyncEnabled`, `RetryStrategy.NextRetryAt`, `ResourceIgnoreDifferences`, `SourceHydrator`, `Operation`, `SyncOperation`, `ApplicationSpec.GetSource`, `GetSources`, `HasMultipleSources`, `AppProjectSpec`, `ProjectRole`, `InlineSyncWindow`, `InlineSyncWindow.Validate`, `OrphanedResourcesMonitorSettings.IsWarn`, `ApplicationDestinationServiceAccount`
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go` at v3.6.3: `AppProject`, `AppProjectStatus`, `IsGroupKindNamePermitted`
- `argo-cd` `pkg/apis/application/v1alpha1/source_integrity.go` at v3.6.3: `SourceIntegrityGitPolicyGPGMode` values
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go` at v3.6.3: `DefaultSyncRetryDuration`, `DefaultSyncRetryMaxDuration`, `DefaultSyncRetryFactor`, `RevisionHistoryLimit`
- `argo-cd` `manifests/crds/application-crd.yaml` and `manifests/crds/appproject-crd.yaml` at v3.6.3 (required fields and validation)
- `argo-cd` `controller/appcontroller.go` at v3.6.3: retry limit check in `processRequestedAppOperation`, orphaned resources check
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: Helm release name default, `ARGOCD_ENV_` prefix, directory include and exclude
- `argo-cd` `util/helm/cmd.go`, `NewCmd`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetKustomizeBinaryPath`, at v3.6.3
- `argo-cd` `util/argo/argo.go`, destination validation, at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3

**Next:** [[03 - Configuration Keys Reference]]
