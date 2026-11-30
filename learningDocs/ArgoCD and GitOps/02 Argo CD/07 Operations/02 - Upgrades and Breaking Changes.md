#argocd #operations #troubleshooting #rbac #diff

# Upgrades and breaking changes

> [!abstract] What you will learn
> - What Argo CD's version numbers promise, and why every minor version you cross needs its upgrade notes read.
> - The upgrade procedure at v3.6.3: plain manifests, HA manifests and self-managed installations, and why server-side apply is now required for all of them.
> - Every breaking or behaviour-changing item from 2.14 to 3.0 through 3.5 to 3.6, with how to detect whether you are affected and how to remediate or opt out.
> - Where the upgrade notes and the code disagree at v3.6.3, and which one to trust.
> - What actually changes inside a running installation during an upgrade: CRDs, mixed-version components, the Redis cache, bundled tools.
> - A repeatable upgrade runbook with pre-checks, staging, verification and a rollback plan.

## The problem

Asha's team upgraded from 2.14 straight to 3.1 on a Friday by changing an image tag. On Monday, developers could no longer see pod logs, a dashboard showing application health per resource was empty, two Applications had orphaned resources nobody could explain, and a CI job that parsed `status.resources[].health` was failing. Every one of these was documented in the 2.14 to 3.0 upgrade notes, with a detection command and an opt-out. Argo CD upgrades are usually uneventful, but minor versions do change defaults, and the notes are the only place those changes are collected. This chapter teaches the procedure and walks through every note from 2.14 to 3.6 so you know what to look for.

The support window (how many minors get patches) and the release cadence are covered in [[09 - Release Cadence, Support and Feature Maturity]]. Managing the installation from Git, which turns an upgrade into a one-line pull request, is in [[01 - Declarative Setup and Self-Management]]. Backups are in [[05 - Argo CD Disaster Recovery and Backups]].

## What the version number promises

`docs/operator-manual/upgrading/overview.md` at v3.6.3 states the rules:

- "The patch release does not introduce any breaking changes."
- "The minor release might introduce minor changes with a workaround. If you are upgrading from v1.3.0 to v1.5.2 please make sure to check upgrading details in both" intermediate notes.
- "The major release introduces backward incompatible behavior changes. It is recommended to take a backup of Argo CD settings using the disaster recovery guide."

Two consequences:

1. **Skipping minors is allowed, skipping notes is not.** Going from 3.2 to 3.6 means reading 3.2-3.3, 3.3-3.4, 3.4-3.5 and 3.5-3.6. The notes are cumulative only in the sense that you must apply all of them.
2. **"Minor" changes can still change what users see.** The 3.4 change to `Missing` health, the 3.6 switch to server-side diff for `ServerSideApply=true` applications and the 3.5 Helm 4 upgrade are all in minor releases.

The notes live in the repository at `docs/operator-manual/upgrading/<from>-<to>.md` at each tag, so the notes at the tag you are upgrading *to* are the ones to read; later patch releases sometimes add items to them (the 3.3 notes, for example, describe a problem in 3.3.0 and 3.3.1 fixed in 3.3.2).

## The procedure at v3.6.3

`overview.md` gives the commands:

```bash
# Non-HA
kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/<version>/manifests/install.yaml
# HA
kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/<version>/manifests/ha/install.yaml
```

Three rules are attached to them.

- **Server-side apply is mandatory.** "The `--server-side --force-conflicts` flags are required because some Argo CD CRDs exceed the size limit for client-side apply." Since 3.3 the ApplicationSet CRD alone is too large for the `last-applied-configuration` annotation (limit 262144 bytes), and a client-side apply fails with `The CustomResourceDefinition "applicationsets.argoproj.io" is invalid: metadata.annotations: Too long`. For a self-managed installation the equivalent is the `ServerSideApply=true` sync option; the 3.3 notes say Argo CD then adds the conflict resolution automatically, and `helm upgrade` users are not affected because Helm does not write that annotation.
- **`--force-conflicts` overwrites your live edits.** From the 3.3 notes: "any custom modifications you've made to fields that are defined in the Argo CD manifests (like `affinity`, `env`, or `probes`) will be overwritten. However, fields not specified in the manifests (like `resources` limits/requests or `tolerations`) will be preserved." Customise with Kustomize patches, not by editing live objects.
- **Apply the whole set, not just the image.** "Even though some releases require only image change it is still recommended to apply whole manifests set." Manifests carry new environment variables, mounts and RBAC rules: 3.6 added the `argocd-tls-certs-cm` mount to the application controller, 3.5 added the `argocd-repo-server-mtls` mounts, and 3.4 wired `GRPC_ENABLE_TXT_SERVICE_CONFIG` into every component. Changing only the image tag misses all of that.

Also check the Kubernetes version: `docs/operator-manual/tested-kubernetes-versions.md` lists 3.6 as tested against v1.37, v1.36, v1.35 and v1.34, and 3.5 against v1.36 to v1.33. Upgrade Kubernetes and Argo CD in an order that keeps you inside a tested pair.

```mermaid
flowchart TD
    A["Read every upgrade note between current and target"] --> B["Run each note's detection command"]
    B --> C{"Affected?"}
    C -->|"yes"| D["Remediate before, or set the documented opt-out"]
    C -->|"no"| E["Back up with argocd admin export"]
    D --> E
    E --> F["Upgrade a staging instance with the full manifest set"]
    F --> G["Verify: versions, conditions, metrics, logs"]
    G --> H{"Healthy for a soak period?"}
    H -->|"yes"| I["Upgrade production, same commit"]
    H -->|"no"| J["Roll back manifests, fix, repeat"]
```

## The notes, 2.14 to 3.6

Each item below gives what changed, how to detect it, and the fix or opt-out, as written in the notes at v3.6.3 and checked against the code where noted.

### 2.14 to 3.0

The notes call 3.0 "a low-risk upgrade containing only minor breaking changes". The list is long all the same.

| Change | Detect | Fix or opt out |
|---|---|---|
| **Fine-grained RBAC no longer inherited.** `update` and `delete` on an application no longer imply `update/*` and `delete/*` on its managed resources | Policies that grant `applications, update` or `delete` and rely on them for resource edits | Add explicit `update/*` or `delete/*` policies, or set `server.rbac.disableApplicationFineGrainedRBACInheritance: "false"` in `argocd-cm`. In code, an empty value means `true` (`util/settings/settings.go`, `ApplicationFineGrainedRBACInheritanceDisabled`). See [[02 - The RBAC Model and Policy Language]] |
| **Logs RBAC enforced.** `server.rbac.log.enforce.enable` is removed; viewing logs needs `logs, get` | Affected if `argocd-rbac-cm` has no `policy.default` and the old flag was unset or `false`. Unaffected with `policy.default: role:readonly` or `role:admin` | Add `p, <role>, logs, get, <project>/*, allow` next to every `applications, get` grant; remove the old flag afterwards |
| **Default `resource.exclusions`.** The base `argocd-cm` now excludes high-churn kinds: `Endpoints`, `EndpointSlice`, `Lease`, the review kinds, `CertificateSigningRequest`, policy reports, cert-manager `CertificateRequest`, several Kyverno report kinds and three Cilium kinds | Any Application that manages one of these kinds | Override or remove the default in `argocd-cm` |
| **Metrics removed.** `argocd_app_sync_status`, `argocd_app_health_status`, `argocd_app_created_time` are gone; the data is labels on `argocd_app_info` | Only present if `ARGOCD_LEGACY_CONTROLLER_METRICS=true` was set | Rewrite dashboards and alerts first ([[03 - Argo CD Metrics and Alerting]]) |
| **Dex RBAC subject.** With Dex, the RBAC subject is `federated_claims.user_id` (Argo CD requests the `federated:id` scope) instead of `sub` | Policies containing base64-looking Dex `sub` values | Decode the old `sub` to find the user ID, rewrite policies; use the new CLI to get tokens with the right claims ([[04 - SSO in Argo CD]]) |
| **Legacy repository config in `argocd-cm` removed** (`repositories`, `repository.credentials`, `helm.repositories`) | `kubectl get cm argocd-cm -n argocd -o=jsonpath="[{.data.repositories}, {.data['repository\.credentials']}, {.data['helm\.repositories']}]"` prints something other than `[, , ]` | Convert to labelled Secrets ([[08 - Private Repositories and Credential Templates]]) |
| **`applyNestedSelectors` ignored**; nested selectors in ApplicationSet matrix and merge generators always apply | ApplicationSet controller log line `ignoring nested selector` | Remove nested selectors that were silently ignored before ([[04 - Matrix, Merge and Post Selectors]]) |
| **Helm 3.17.1**: a `null` in `values.yaml` now overrides the chart default with `null` | Charts whose values files contain `null` objects | Remove the `null` values |
| **Annotation-based tracking by default** | `application.resourceTrackingMethod` unset or `label` | Most users: upgrade, then sync every Application once so orphan detection works on the next sync. Applications with `ApplyOutOfSyncOnly=true` must be synced explicitly without that option. Opt out with `application.resourceTrackingMethod: label` ([[04 - Resource Tracking]]) |
| `cluster.inClusterEnabled: "false"` now makes in-cluster Applications `Unknown`; deleting them leaves resources | That setting is present | Migrate or clean up in-cluster Applications before upgrading |
| **Status updates ignored by default** through a base `resource.customizations.ignoreResourceUpdates.all` with `/status` | Always on | Override in `argocd-cm` ([[12 - Reconciliation Timing and Webhooks]]) |
| **Resource health no longer stored in the Application** (`status.resources[].health`); `status.resourceHealthSource: appTree` instead | Tools that read `.status.resources[].health`; notification templates using it | Use `argocd app get -o json` or the API; or set `controller.resource.health.persist: "true"` in `argocd-cmd-params-cm` |
| Empty plugin environment variables are now passed to config management plugins | Plugins that treat an empty variable differently from an unset one | Adjust the plugin |
| **`ignoreDifferences` also ignores resource updates** (`ignoreDifferencesOnResourceUpdates` defaults to true, `util/settings/settings.go`, `GetDefaultDiffOptions`) | Always on | `resource.compareoptions: ignoreDifferencesOnResourceUpdates: false` |
| **Status ignored for all kinds in diffs** (was CRDs only). In code, empty means "all" (`IgnoreResourceStatusInAll`) | You manage `status` fields in Git | `resource.compareoptions: ignoreResourceStatusField: crd` ([[03 - Diff Customization and ignoreDifferences]]) |
| `spec.preserveUnknownFields` on CRDs no longer ignored | CRDs in Git with `preserveUnknownFields: false` show `OutOfSync` | Remove the field, or add an `ignoreDifferences` for `/spec/preserveUnknownFields` |
| Project API responses sanitised (GHSA-786q-9hcg-v9ff): project-scoped repository and cluster credentials are no longer returned | Clients that read credentials from the project API | Read them from the repository and cluster APIs with the right permissions |

> [!warning] The health-persistence detection step in the 3.0 notes does not match the code
> The notes say "If the value is empty or true, the health status is persisted in the Application CR." In code at v3.6.3 the controller flag is `--persist-resource-health`, defaulting to `env.ParseBoolFromEnv("ARGOCD_APPLICATION_CONTROLLER_PERSIST_RESOURCE_HEALTH", false)` (`cmd/argocd-application-controller/commands/argocd_application_controller.go`), and the manifests fill that variable from `controller.resource.health.persist` with `optional: true`. An empty or missing key therefore means **not** persisted. The notes' second check, a non-empty `.status.resourceHealthSource` on an Application, is the reliable one.

### 3.0 to 3.1

| Change | Detect | Fix |
|---|---|---|
| Symlinks in the API server's `--staticassets` directory that point outside it now return HTTP 500 | Custom UI assets using symlinks | Copy files instead of linking |
| v1 resource actions endpoint deprecated in favour of `/api/v1/applications/{name}/resource/actions/v2` | API server log `RunResourceAction was called. RunResourceAction is deprecated ...` | Move API clients to the v2 endpoint ([[10 - Resource Actions]]) |
| OIDC authorization code flow with PKCE (Proof Key for Code Exchange, the OAuth extension that protects public clients) is now handled by the server, not the UI | `oidc.config` contains `enablePKCEAuthentication: true` | Register `https://argocd.example.com/auth/callback` as a redirect URI at the identity provider |
| Helm 3.18.4, Kustomize 5.7.0 | n/a | No breaking changes per the notes |

### 3.1 to 3.2

| Change | Detect | Fix |
|---|---|---|
| **Source Hydrator (Beta) paths must be non-root** | `spec.sourceHydrator.syncSource.path` empty, missing or `.` | Use a subdirectory; delete stale hydration output at the repository root by hand ([[09 - The Source Hydrator]]) |
| `.argocd-source.yaml` can now set the Kustomize version | n/a | New capability |
| `kustomizeOptions.binaryPath` deprecated in the internal repo server gRPC API | Repo server log `kustomizeOptions.binaryPath is deprecated, use KustomizeOptions.versions instead` | Only matters for direct gRPC clients |
| **CronJob health check added**: Applications may turn `Degraded` from a failed CronJob job | Applications containing CronJobs | Expected; annotate a CronJob with `argocd.argoproj.io/ignore-healthcheck: "true"` to exclude it ([[09 - Health Assessment and Lua Health Checks]]) |
| ApplicationSet `status.resources` capped at 5000 entries | Large ApplicationSets | `applicationsetcontroller.status.max.resources.count` (code default 5000, `--max-resources-status-count`) |

The 3.2 notes open with a warning about repo server lock contention in large monorepos, fixed in a later patch; it shows why you upgrade to the latest patch of a minor, not its `.0`.

### 3.2 to 3.3

| Change | Detect | Fix |
|---|---|---|
| **Server-side apply required** for upgrades (ApplicationSet CRD size) | Upgrade fails with the annotation-size error | `--server-side --force-conflicts`, or `ServerSideApply=true` on a self-managing Application. If you set `ClientSideApplyMigration=false` to work around a 3.3.0/3.3.1 bug, remove it from 3.3.2 on ([[01 - Declarative Setup and Self-Management]]) |
| **Source Hydrator uses git notes** to record the last hydrated dry commit; a hydrated commit is only pushed when manifests change | Automation that expects one hydrated commit per dry commit | Read the hydrator's git note instead |
| **Source Hydrator no longer cleans the application path** before writing | Pipelines that relied on stale files disappearing | Clean up stale files yourself |
| Anonymous `GET /api/v1/settings` no longer returns `resourceOverrides` | Anonymous clients reading it | Authenticate |
| New `ARGOCD_K8S_SERVER_SIDE_TIMEOUT` separates the Kubernetes server-side request timeout from `ARGOCD_K8S_TCP_TIMEOUT` | Tuned `ARGOCD_K8S_TCP_TIMEOUT` | Set the new variable if you relied on the old coupling |
| `--self-heal-backoff-cooldown-seconds` deprecated | Flag in your manifests | At v3.6.3 the flag is marked "deprecated and has no effect" (`MarkDeprecated` in the controller command); remove it |
| Helm 3.19.2 (Helm 2 no longer supported), Kustomize 5.8.0 (namespace propagation fix for Helm charts in kustomizations) | Kustomizations with `helmCharts` | Review namespaces in rendered output |

### 3.3 to 3.4

| Change | Detect | Fix |
|---|---|---|
| **Cluster version format** `vMajor.Minor.Patch` instead of `Major.Minor` (backported to 3.3.3) | ApplicationSet cluster generators selecting on `argocd.argoproj.io/kubernetes-version` with `auto-label-cluster-info` | Update selectors to the new format; CMP plugins' `KUBE_VERSION` is unchanged ([[02 - List, Cluster and Git Generators]]) |
| **`Missing` health only when all resources are missing**; otherwise health aggregates existing resources | Automation using Application health `Missing` to detect deleted resources | Use sync status `OutOfSync` instead |
| **gRPC DNS TXT service-config lookups disabled** to avoid DNS storms in dual-stack clusters | n/a | Re-enable per component with `<component>.grpc.enable.txt.service.config: "true"` (see the warning below) |
| Dex 2.45.0: `ContinueOnConnectorFailure` on by default | Dex configurations that depend on failing hard | `dexserver.connector.failure.continue: "false"` |
| go-oidc 3.17.0 verifies the signature before claims: an expired token signed with a rotated-out key sends the user to the login page instead of straight to SSO | Identity providers that drop old keys immediately | Keep old keys published longer than the token lifetime |
| OpenTelemetry `1.42.0` with semantic conventions `v1.40.0` | Dashboards built on OpenTelemetry metric names | Update them ([[04 - Logs, Tracing and Observability]]) |

> [!info] How the TXT lookup default really works
> The notes say `GRPC_ENABLE_TXT_SERVICE_CONFIG` "is now set to `false` by default for all ArgoCD components" and name only `controller.grpc.enable.txt.service.config` for re-enabling. In the source, the default comes from the image: the `Dockerfile` sets `ENV GRPC_ENABLE_TXT_SERVICE_CONFIG=false`. Each component's manifest then maps its own key with `optional: true`: `controller.`, `server.`, `reposerver.`, `commitserver.` and `applicationsetcontroller.grpc.enable.txt.service.config`. With the key absent, Kubernetes does not set the variable and the image value applies; the gRPC library's own default (`EnableTXTServiceConfig = boolFromEnv("GRPC_ENABLE_TXT_SERVICE_CONFIG", true)` in grpc-go v1.84.0, the version in `go.mod`) would otherwise be `true`. So a custom image built without that `ENV` line silently brings the lookups back.

### 3.4 to 3.5

| Change | Detect | Fix |
|---|---|---|
| UI CSS class for an application on its details page is now prefixed `user-app-` | Custom styles targeting `.application-details.<app>` | Update selectors |
| **Helm 4** (the notes name 4.2.0 and 4.2.1; `hack/tool-versions.sh` at v3.6.3 pins `HELM_VERSION=4.3.2`). Plain-HTTP OCI registries now need explicit opt-in | OCI repositories or chart dependencies served over plain HTTP | Set `insecureOCIForceHttp: "true"` on the repository Secret (CLI 3.5: `--insecure-oci-force-http`), and register plain-HTTP dependency registries too. Setting both `--insecure-skip-server-verification` and `--insecure-oci-force-http` makes Helm drop `--plain-http`: no workaround. `spec.source.helm.version: v3` is ignored ([[04 - Helm in Argo CD]], [[05 - OCI Sources]]) |
| UI moved to React 19; UI extensions must externalise `react/jsx-runtime` | Browser error `Extension <name>.js failed to load: TypeError ...` | Rebuild extensions ([[03 - UI Extensions and Proxy Extensions]]) |
| gRPC event-listing methods return an Argo CD `EventList` type | Generated gRPC clients calling `ListResourceEvents` or `ListEvents` | Regenerate clients; REST and the CLI are unaffected |
| **Impersonation (Beta) extended to API server operations**: logs, events, resource get/patch/delete and actions use the project's `destinationServiceAccounts` | Impersonation enabled | Grant those service accounts the listed verbs ([[06 - Sync Impersonation and Multi-Tenant Designs]]) |
| SSH repositories without credentials now verify host keys against `argocd-ssh-known-hosts-cm` | Host keys baked into a custom repo server image | Move them into the ConfigMap |
| GnuPG verification replaced by Source Integrity; `.spec.signatureKeys` and `argocd proj add-signature-key` deprecated | Projects with signature keys | Migrate to `sourceIntegrity` ([[02 - Supply Chain and Source Integrity]]) |
| `--repo-server-strict-tls` deprecated in favour of `--repo-server-ca-cert-path`; opt-in repo server mTLS through the `argocd-repo-server-mtls` Secret | The old flag in your manifests | Migrate; at v3.6.3 the flag still exists and is marked deprecated in every component |
| `sbom.tar.gz` UI dependency list is now SPDX 2.3 JSON | Supply-chain tooling reading only `*.spdx` | Handle the new file |

### 3.5 to 3.6

| Change | Detect | Fix |
|---|---|---|
| Repo server OTLP headers variable renamed to `ARGOCD_REPO_SERVER_OTLP_HEADERS` (the old `ARGOCD_REPO_OTLP_HEADERS` is no longer read) | A custom patch setting the old name | Rename it; the shipped manifests already use the new one |
| OTLP header values may contain `=`; `otlp.insecure` now alone decides TLS; the collector CA can come from `argocd-tls-certs-cm`; the controller mounts that ConfigMap | Tracing set up with `OTEL_EXPORTER_OTLP_*` certificate variables | Set `otlp.insecure: "false"` explicitly where TLS is wanted |
| Tracing sampler is parent-based, rate set by `--otlp-sample-ratio` (default `1.0`); an inbound `traceparent` marked not-sampled is honoured | A proxy that injects trace context | Expected; set the same ratio on every component |
| `argocd app diff --local --server-side-generate` default `--local-include` adds `*.tpl` and `Chart.lock` | Scripts passing their own `--local-include` | A custom list replaces the defaults entirely |
| **`ServerSideApply=true` now implies server-side diff** (`controller/state.go`, `shouldUseServerSideDiff`); the Structured-Merge Diff strategy is removed | Applications with `ServerSideApply=true` | Expect extra kube-apiserver dry-run requests and validating webhooks surfacing as diff errors; opt out per Application with `argocd.argoproj.io/compare-options: ServerSideDiff=false` ([[02 - How Diffing Works]]) |
| GitOps Promoter `PromotionStrategy` and `ChangeTransferPolicy` report `Healthy` (not `Progressing`) during an active promotion | Alerts keyed on `Progressing` for these kinds | Use the health message or Promoter status |
| `Updated health status` events gain a `(Caused by ...)` suffix naming up to three resources | Parsers of that event message | Tolerate the suffix |
| Progressive syncs (Beta) refresh the owned Applications that have not reconciled since the change and have no pending refresh, and wait for them before progressing | Large ApplicationSets with progressive sync | Expect slower steps ([[07 - Progressive Syncs]]) |
| Health checks report pending finalizers for terminating resources; checks may return `deletionMessage` | n/a | New capability ([[09 - Health Assessment and Lua Health Checks]]) |
| Ephemeral `configHash` on the `Cluster` API object | n/a | Treat as opaque |

## Example

A pre-upgrade check for a 3.2 installation moving to 3.6.3, assembled from the detection commands in the notes. It only reads.

```bash
#!/usr/bin/env bash
# Pre-upgrade checks, Argo CD 3.2 -> 3.6.3. Read-only. Namespace: argocd.
set -euo pipefail
NS=argocd

echo "== Running versions"
kubectl -n "$NS" get deploy,sts -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.template.spec.containers[0].image}{"\n"}{end}'

echo "== 3.3: CRDs still owned by client-side apply (will need SSA)"
kubectl get crd applications.argoproj.io -o jsonpath='{.metadata.managedFields[*].manager}{"\n"}'

echo "== 3.3: ClientSideApplyMigration=false left over from 3.3.0/3.3.1"
kubectl -n "$NS" get applications.argoproj.io -o json \
  | jq -r '.items[] | select(.spec.syncPolicy.syncOptions[]? == "ClientSideApplyMigration=false") | .metadata.name'

echo "== 3.3: deprecated self-heal cooldown flag"
kubectl -n "$NS" get sts argocd-application-controller -o yaml | grep -n self-heal-backoff-cooldown || true

echo "== 3.4: cluster generators selecting on Kubernetes version"
kubectl -n "$NS" get applicationsets.argoproj.io -o json \
  | jq -r '.items[] | select(tostring | test("kubernetes-version")) | .metadata.name'

echo "== 3.5: plain-HTTP OCI repositories"
kubectl -n "$NS" get secret -l argocd.argoproj.io/secret-type=repository -o json \
  | jq -r '.items[] | select((.data.enableOCI // "" | @base64d) == "true" or (.data.type // "" | @base64d) == "oci") | .metadata.name'

echo "== 3.5: impersonation enabled (API operations now impersonated)"
kubectl -n "$NS" get cm argocd-cm -o jsonpath='{.data.application\.sync\.impersonation\.enabled}{"\n"}'

echo "== 3.5: GnuPG signature keys in projects"
kubectl -n "$NS" get appprojects.argoproj.io -o json | jq -r '.items[] | select(.spec.signatureKeys) | .metadata.name'

echo "== 3.6: Applications that will switch to server-side diff"
kubectl get applications.argoproj.io -A -o json \
  | jq -r '.items[] | select(.spec.syncPolicy.syncOptions[]? == "ServerSideApply=true") | "\(.metadata.namespace)/\(.metadata.name)"'

echo "== 3.6: old repo server OTLP variable"
kubectl -n "$NS" get deploy argocd-repo-server -o yaml | grep -n ARGOCD_REPO_OTLP_HEADERS || true
```

If you need time before adopting a default, the documented opt-outs restore earlier behaviour. An illustrative `argocd-cm` patch that keeps three 2.x behaviours while dashboards and policies are migrated:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  # 3.0: keep label tracking until every Application has been synced once.
  application.resourceTrackingMethod: label
  # 3.0: update/delete on an application still imply update/* and delete/* on its resources.
  server.rbac.disableApplicationFineGrainedRBACInheritance: "false"
  # 3.0: diff status fields again for everything except CRDs, and stop
  # ignoring resource updates for fields in ignoreDifferences.
  resource.compareoptions: |
    ignoreResourceStatusField: crd
    ignoreDifferencesOnResourceUpdates: false
```

> [!info] Built from
> `docs/operator-manual/upgrading/overview.md`, `2.14-3.0.md`, `3.0-3.1.md`, `3.1-3.2.md`, `3.2-3.3.md`, `3.3-3.4.md`, `3.4-3.5.md` and `3.5-3.6.md` at v3.6.3, with defaults checked in `util/settings/settings.go` and the component commands. The script uses `jq` and only reads. The `argocd-cm` patch is a temporary bridge: every opt-out is a decision to revisit, not a permanent setting.

## Under the hood

What actually happens to a running installation when the new manifests are applied:

1. **CRDs first.** The Application, AppProject and ApplicationSet CRDs (all `v1alpha1`) are replaced with the new schemas. Server-side apply is what makes this possible at their size; with a self-managing Application, gitops-engine orders CRDs ahead of other kinds in a sync (`gitops-engine/pkg/sync/sync_tasks.go` lists `CustomResourceDefinition` early in its kind order).
2. **Settings objects.** The base `argocd-cm` carries defaults (since 3.0, exclusions and ignore-update customizations). With server-side apply those base keys are updated and your own keys survive; with a hand-edited live `argocd-cm`, `--force-conflicts` takes back only the keys the manifests declare ([[01 - Declarative Setup and Self-Management]]).
3. **Rolling restarts and mixed versions.** Deployments and the controller StatefulSet roll independently, so for a few minutes old and new API servers, controllers and repo servers talk to each other. The gRPC API between components is internal (the 3.2 notes: "generally considered an internal API") and changes in it are made with deprecation periods, which is what makes the rolling upgrade work. A sync in progress survives the controller restart because its state is in the Application status (`processRequestedAppOperation` logs `Resuming in-progress operation`).
4. **The Redis cache is kept.** Cache keys are suffixed with `common.CacheVersion` (`util/cache/cache.go`, `generateFullKey`), a constant (`"1.8.3"` at v3.6.3) that is not the release version. Cached manifests from the old repo server stay valid unless that constant changes. If a new Helm or Kustomize version renders differently, cached manifests from the old version are served until the cache entry expires or a hard refresh regenerates them ([[07 - Redis and the Caching Layers]], [[01 - Refresh, Hard Refresh and Sync]]).
5. **Bundled tools change.** The repo server image bundles Helm and Kustomize at the versions in `hack/tool-versions.sh` (at v3.6.3: Helm 4.3.2, Kustomize 5.8.3). A tool upgrade is a manifest-rendering change for every Application that uses it, which is why the notes list each one.
6. **Settings are re-read, not migrated.** There is no migration step for `argocd-cm`. Removed keys (such as the 2.x legacy repository list) are simply no longer read, and new defaults apply wherever a key is absent. That is why each note gives a detection command for the old key.

> [!question] Verify against current documentation
> The upgrade notes describe no downgrade procedure. Rolling back means re-applying the previous version's manifests (including its CRDs) or restoring from an `argocd admin export` backup ([[05 - Argo CD Disaster Recovery and Backups]]). Whether fields written by the newer version survive the older CRD schema depends on the specific change; test a rollback on staging before relying on it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `metadata.annotations: Too long: may not be more than 262144 bytes` during upgrade | Client-side apply of the CRDs | `--server-side --force-conflicts`, or `ServerSideApply=true` |
| Custom `env`, `affinity` or probes vanished after upgrade | `--force-conflicts` took the fields back from your live edits | Move customisations into Kustomize patches |
| Users lost the Logs tab after 3.0 | Logs RBAC enforced, no `logs, get` grant | Add `logs, get` policies |
| Users can update an Application but not edit its resources after 3.0 | Fine-grained RBAC inheritance disabled | Add `update/*`, `delete/*` policies or opt out |
| Resources left behind after the first post-3.0 sync that deleted something | Switch to annotation tracking before a sync wrote the annotations | Sync every Application once after the upgrade; remove orphans by hand |
| Dashboards empty for `argocd_app_health_status` | Metric removed in 3.0 | Use `argocd_app_info{health_status=...}` |
| CI parsing `.status.resources[].health` breaks | Health no longer persisted in the Application | Use the API, or `controller.resource.health.persist: "true"` |
| Helm OCI chart pulls fail with `http: server gave HTTP response to HTTPS client` after 3.5 | Helm 4 needs explicit plain HTTP | `insecureOCIForceHttp: "true"` on the repository (and dependency repositories) |
| More kube-apiserver load and new diff errors from admission webhooks after 3.6 | `ServerSideApply=true` now means server-side diff | Expected; opt out per Application with `ServerSideDiff=false` if needed |
| A UI extension fails to load after 3.5 | React 19 | Rebuild the extension |
| Rendering differs for a few Applications after upgrade, then changes again later | New bundled Helm or Kustomize, plus cached manifests from the old version | Hard refresh affected Applications after the upgrade |
| Only the image tag was changed and a new feature or mount does not work | Manifest changes (env, volumes, RBAC) not applied | Apply the full manifest set |

## Debugging

- **Confirm every component runs the target version.** `argocd version` prints client and server versions. `argocd_info{version}` is exported by the controller and the API server ([[03 - Argo CD Metrics and Alerting]]). `kubectl -n argocd get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.containers[0].image}{"\n"}{end}'` finds stragglers.
- **Look for deprecation warnings.** The notes quote the log lines: `RunResourceAction was called. RunResourceAction is deprecated ...` (API server), `kustomizeOptions.binaryPath is deprecated, use KustomizeOptions.versions instead` (repo server), `ignoring nested selector` (ApplicationSet controller), and flag deprecation messages printed by cobra when a deprecated flag such as `--repo-server-strict-tls` is used.
- **Check conditions across all Applications.** `kubectl get applications.argoproj.io -A -o json | jq -r '.items[] | select(.status.conditions) | "\(.metadata.name): \([.status.conditions[].type] | join(","))"'` lists every Application with a condition. A spike in `ComparisonError` right after an upgrade points at rendering (tool versions) or diffing (server-side diff, status fields).
- **Compare sync status before and after.** Record `argocd app list -o wide` before the upgrade. Applications that flip to `OutOfSync` without a commit point at a changed default: status-field diffing, `preserveUnknownFields`, tracking method.
- **Watch the metrics during the rollout.** `argocd_app_reconcile` latency, `argocd_cluster_connection_status` and `workqueue_depth{name="app_reconciliation_queue"}` show whether the new controller has caught up.

## When to use which upgrade path

| Situation | Choose | Avoid |
|---|---|---|
| Self-managed installation from Git | Change the base ref in a pull request after the pre-checks; let the self-managing Application sync with `ServerSideApply=true` | Editing image tags on live objects |
| Hand-installed, small, non-critical | `kubectl apply --server-side --force-conflicts -f .../<version>/manifests/install.yaml` | Client-side `kubectl apply` |
| Several minors behind | One upgrade through every note, or one minor at a time with a soak in between when many notes apply to you | Skipping the notes because "minor releases are safe" |
| Critical production | Staging first with the same commit, a soak period, then production; latest patch of the target minor | A `.0` release on a Friday |
| Need a new default later | Use the documented opt-out temporarily, with a ticket to remove it | Pinning opt-outs forever |
| Helm-installed | `helm upgrade` with the chart version that ships the target app version; read the same notes | Assuming the chart changelog replaces the upgrade notes |

## Sources

- `argo-cd` `docs/operator-manual/upgrading/overview.md`, `2.14-3.0.md`, `3.0-3.1.md`, `3.1-3.2.md`, `3.2-3.3.md`, `3.3-3.4.md`, `3.4-3.5.md`, `3.5-3.6.md`, at v3.6.3
- `argo-cd` `docs/operator-manual/tested-kubernetes-versions.md` at v3.6.3
- `argo-cd` `util/settings/settings.go` (`ApplicationFineGrainedRBACInheritanceDisabled`, `GetTrackingMethod`, `GetDefaultDiffOptions`, `IgnoreResourceStatusField` handling), at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` (`--persist-resource-health`, `--self-heal-backoff-cooldown-seconds`, `--repo-server-strict-tls`), `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` (`--max-resources-status-count`), `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-repo-server/commands/argocd_repo_server.go` (`ARGOCD_REPO_SERVER_OTLP_HEADERS`, `--otlp-sample-ratio`), at v3.6.3
- `argo-cd` `Dockerfile` (`ENV GRPC_ENABLE_TXT_SERVICE_CONFIG=false`) and `manifests/base/*` (per-component `*.grpc.enable.txt.service.config` mappings), at v3.6.3
- grpc-go `internal/envconfig/envconfig.go` at v1.84.0 (`EnableTXTServiceConfig` default), fetched 2026-11-30
- `argo-cd` `controller/state.go` (`shouldUseServerSideDiff`), `controller/appcontroller.go` (`processRequestedAppOperation`), at v3.6.3
- `argo-cd` `util/cache/cache.go` and `common/common.go` (`CacheVersion`), at v3.6.3
- `argo-cd` `hack/tool-versions.sh` (Helm and Kustomize versions), at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_tasks.go` (kind order), at v3.6.3

## Key takeaways

- Patch releases are safe; every minor you cross has notes you must read and act on; majors deserve a backup first.
- Upgrade with the full manifest set and server-side apply (`--server-side --force-conflicts` or `ServerSideApply=true`). Client-side apply cannot handle the CRDs since 3.3.
- Customise with patches, never live edits: `--force-conflicts` takes declared fields back.
- 3.0 changed RBAC inheritance, logs RBAC, tracking method, status diffing, health persistence and default exclusions; each has a detection command and an opt-out.
- 3.5 brought Helm 4 (plain-HTTP OCI opt-in) and React 19 for UI extensions; 3.6 made `ServerSideApply=true` imply server-side diff.
- When the notes and code disagree, the code wins: health is not persisted when the key is empty; TXT lookups are off because of the image's `ENV`.
- Upgrades keep the Redis cache and change bundled tools; hard-refresh Applications whose rendering depends on a changed tool.

## Common misconceptions

- **"A minor release never needs action."** 3.0 through 3.6 all contain behaviour changes with remediation steps.
- **"Changing the image tag is an upgrade."** The manifests change too: environment variables, mounts, RBAC and CRDs.
- **"`kubectl apply -f install.yaml` still works."** Not since 3.3, without `--server-side`.
- **"I can jump from 3.2 to 3.6 by reading the 3.5-3.6 notes."** You need all four sets.
- **"An upgrade flushes the cache, so everything re-renders with the new Helm."** The cache key version is a constant; old entries stay until they expire or you hard refresh.
- **"The upgrade notes are always right."** At v3.6.3 at least the 3.0 health-persistence detection text contradicts the code.

## Self-check questions

1. You are on 3.1.8 and want 3.6.3. Which notes do you read, and in what order do you apply their remediations?
2. Why does `kubectl apply -f install.yaml` fail at v3.6.3, and what exactly does `--force-conflicts` do to a live `env` entry you added by hand?
3. After a 2.14 to 3.0 upgrade, a developer can sync but cannot see logs, and another can update an Application but not delete a Pod in it. Explain both and give two ways to fix each.
4. The 3.0 notes say an empty `controller.resource.health.persist` means health is persisted. Is that true at v3.6.3? How do you check reliably?
5. A team uses `ServerSideApply=true` everywhere and notices more kube-apiserver requests after moving to 3.6. Why, and how can one Application opt out?
6. After upgrading, a Helm-based Application renders with old output for some hours and then changes without a commit. Explain.

> [!success]- Answers
> 1. 3.1-3.2, 3.2-3.3, 3.3-3.4, 3.4-3.5 and 3.5-3.6, at the 3.6.3 tag. Remediate everything that must happen before the upgrade (for example plain-HTTP OCI repositories, impersonation service account permissions, CRDs needing server-side apply), then upgrade with the full manifest set, then do the post-upgrade steps.
> 2. The ApplicationSet CRD is larger than the 262144-byte annotation limit, and client-side apply stores the whole object in `last-applied-configuration`. `--force-conflicts` makes the apply take ownership of conflicting fields: if the shipped manifest declares the container's `env` list, your hand-added entry in it is overwritten; fields the manifests do not declare (resources, tolerations) are preserved.
> 3. Logs: 3.0 enforces `logs, get`; fix with explicit `logs, get` policies or a default role that has them (`policy.default: role:readonly`). Pod deletion: fine-grained inheritance is disabled, so `applications, delete` no longer covers `delete/*`; add `delete/*/Pod/*`-style policies or set `server.rbac.disableApplicationFineGrainedRBACInheritance: "false"`.
> 4. No. The controller flag `--persist-resource-health` defaults to false from `ARGOCD_APPLICATION_CONTROLLER_PERSIST_RESOURCE_HEALTH`, which the manifests fill from that optional key; empty means not persisted. Check `.status.resourceHealthSource` on an Application: `appTree` means health is stored outside the Application.
> 5. From 3.6, `shouldUseServerSideDiff` turns on server-side diff for any Application with `ServerSideApply=true`, and each diff is an SSA dry-run against the kube-apiserver (cached, but repeated on refresh, new revision, spec change or resourceVersion change). Opt out with the annotation `argocd.argoproj.io/compare-options: ServerSideDiff=false`.
> 6. The upgrade changed the bundled Helm version, but Redis cache keys use the constant `CacheVersion`, so manifests generated by the old repo server stayed cached. When the entry expired (or a hard refresh ran), the new Helm rendered different output.

## Exercises

1. Read `docs/operator-manual/upgrading/2.3-2.4.md` and `2.4-2.5.md` at v3.6.3 and list which of their items still affect a 3.x installation that was upgraded continuously from 2.3.
2. Extend the pre-upgrade script in the example with the detection commands from the 2.14 to 3.0 notes, so it can be run before a 2.14 to 3.6.3 upgrade.
3. Write a staging upgrade plan for an HA installation with 2000 Applications: what you measure before, during and after, and which values of which metrics make you stop.
4. Find the code that reads `application.resourceTrackingMethod` and explain what happens to an Application synced with label tracking when the method changes to annotation.

## What changed in your mental model?

Before: upgrading Argo CD means bumping a version, and minor versions are drop-in. After: an upgrade is a reviewed change with a procedure: read every intermediate note, run its detection commands, remediate or opt out deliberately, apply the full manifest set with server-side apply, verify with versions, conditions, logs and metrics, and know that the Redis cache and bundled tools change rendering on their own schedule. Where notes and code disagree, the code is the authority.

## Can you explain this to a teammate?

A teammate asks why the platform team blocks "just bump the tag to 3.6.3" pull requests and insists on a checklist. In two minutes, explain the version promise, the server-side apply requirement, two 3.0 changes that would hit your users, and the 3.6 diff change.

## Red-team this design

> To stay current, a CronJob runs every Monday: it reads the latest Argo CD release from the GitHub API, and runs `kubectl set image` on every Argo CD Deployment and StatefulSet to the new tag. If the pods become ready, the job is done. Upgrade notes are not read because "the job only does minor and patch upgrades". There is no staging instance.

What can go wrong?

> [!success]- Discussion
> - **Only images change.** CRDs, environment variables, mounts and RBAC from the new manifests are never applied: new CRD fields are rejected or pruned by the old schema, features that depend on new mounts (repo server mTLS, controller access to `argocd-tls-certs-cm`) silently do not work.
> - **"Minor and patch only" still crosses breaking changes.** A Monday that moves 3.4 to 3.5 brings Helm 4 and breaks plain-HTTP OCI charts and old UI extensions; a move to 3.6 switches server-side diff on.
> - **Pod readiness is not success.** The upgrade can leave every pod ready while Applications turn `OutOfSync` or `Degraded` from changed defaults.
> - **Latest release, not latest patch of a tested line.** The job may pick up a `.0` with known issues (as the 3.2 and 3.3 notes show), and may not match the cluster's Kubernetes version in `tested-kubernetes-versions.md`.
> - **No staging, no backup, no rollback plan.**
> - **Better:** pin the version in Git, open an automated pull request for new releases, attach the relevant upgrade notes and the detection script output, upgrade staging with the full manifest set and server-side apply, soak with metric checks, then promote the same commit.

## Common interview and system-design question

*"How do you upgrade Argo CD safely across several minor versions in production?"* A strong answer covers the version promise and reading every intermediate note at the target tag; running each note's detection commands and choosing remediation or a temporary opt-out; backing up with `argocd admin export`; applying the full manifest set with server-side apply (or `ServerSideApply=true` for a self-managed installation) because the CRDs exceed the client-side annotation limit; staging with the same commit and a soak period; verifying with `argocd version`, `argocd_info`, Application conditions, sync and health distributions and controller queue metrics; hard-refreshing when bundled Helm or Kustomize changed; and a tested rollback plan. Naming concrete changes (3.0 RBAC and tracking, 3.5 Helm 4, 3.6 server-side diff) shows real experience.

## What to build next

Turn the example script into a CI job in your Argo CD configuration repository that runs against staging whenever a pull request changes the base ref, and posts its output on the pull request. Then read [[03 - Argo CD Metrics and Alerting]] to build the dashboards and alerts that tell you an upgrade went well.

**Next:** [[03 - Argo CD Metrics and Alerting]]
