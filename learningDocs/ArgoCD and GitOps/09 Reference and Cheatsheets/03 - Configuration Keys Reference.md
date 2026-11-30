#argocd #reference #scaling #rbac

# Configuration keys reference

> [!abstract] What you will learn
> - Every key of `argocd-cm`, `argocd-cmd-params-cm`, `argocd-rbac-cm` and `argocd-secret` at v3.6.3, with the default the code applies when the key is absent.
> - Which component reads each `argocd-cmd-params-cm` key, through which environment variable, and that a change needs a restart.
> - The keys whose documented default or behaviour differs from the code, and two keys that have no effect at all.
> - Which keys are Alpha or Beta.
> - The chapter that explains each key.

This page is for lookup. Defaults come from the code that reads each key: `util/settings/settings.go` and `util/settings/accounts.go` for `argocd-cm` and `argocd-secret`, `util/rbac/rbac.go` for `argocd-rbac-cm`, and the flag definitions in `cmd/*/commands` for `argocd-cmd-params-cm`. The annotated examples `docs/operator-manual/argocd-cm.yaml`, `argocd-cmd-params-cm.yaml`, `argocd-rbac-cm.yaml` and `argocd-secret.yaml` at v3.6.3 were compared against the code; where they disagree, the table follows the code and a "Docs differ" note says so. How and when each object is read is explained in [[09 - Configuration Surfaces]].

Rules that apply to every table:

- `argocd-cm`, `argocd-rbac-cm`, `argocd-secret` and `argocd-cmd-params-cm` must carry the label `app.kubernetes.io/part-of: argocd` (`partOfArgoCDSelector`), or the settings manager does not see them ([[09 - Configuration Surfaces]]).
- Boolean keys are compared as strings. Where the table says "`true` only if `"true"`", any other value, including `True` or `yes`, means `false`.
- `argocd-cm` and `argocd-secret` are read at use, so most changes apply without a restart. `argocd-cmd-params-cm` keys become environment variables at container start, so a change needs a restart of the workloads that read the key.

## Docs and code differences found at v3.6.3

| Key | Docs say | Code does |
|---|---|---|
| `reposerver.metrics.listen.address` | Listen address for repo server metrics | The manifests map the key to `ARGOCD_REPO_SERVER_LISTEN_METRICS_ADDRESS`, but the flag reads `ARGOCD_REPO_SERVER_METRICS_LISTEN_ADDRESS` (`cmd/argocd-repo-server/commands/argocd_repo_server.go`), so the key has no effect and metrics listen on `0.0.0.0` |
| `server.metrics.listen.address` | Listen address for API server metrics | No effect; see the warning in [[03 - The API Server]] |
| `applicationsetcontroller.wq.maxdelay.ns` | Default `1000000000` (1 s) | Default `(1000*time.Second).Nanoseconds()`, which is 1000 s |
| `server.dex.server` | Default `http://argocd-dex-server:5556` | Default `argocd-dex-server:5556` (`common.DefaultDexServerAddr`); `DexServerAddressWithProtocol` (`util/dex/dex.go`) adds `http://` or `https://` depending on the Dex TLS settings |
| `resource.exclusions` | "events.k8s.io and metrics.k8s.io are excluded by default" | Also core `Event` and `coordination.k8s.io/Lease` (`coreExcludedResources`, `util/settings/resources_filter.go`) |
| `helm.valuesFileSchemes` | "additional custom remote values file schemes (http are https are allowed by default)" | Setting the key replaces the default list `https,http` rather than adding to it (`GetHelmSettings`) |
| `kustomize.buildOptions.<version>` | Build options for one Kustomize version | Parsed, but only the global `kustomize.buildOptions` is applied ([[03 - Kustomize in Argo CD]]) |
| `reposerver.parallelism.limit` | Example value `"1"` | Code default `0`, no limit |
| `redis.sentinel.master` | Example value `""` | Code default `master` |

## argocd-cm

### Server, URLs and login

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `url` | `""` | External URL of Argo CD; used for SSO redirects, links and notifications; validated with a warning only | [[04 - SSO in Argo CD]] |
| `additionalUrls` | none | YAML list of other URLs the UI is reached at, accepted as SSO redirect targets | [[04 - SSO in Argo CD]] |
| `dex.config` | `""` | Dex configuration; enables the bundled Dex | [[04 - SSO in Argo CD]] |
| `dex.auth.connectorId` | `""` | Dex connector to redirect to directly; ignored when `oidc.config` is set | [[04 - SSO in Argo CD]] |
| `oidc.config` | `""` | External OpenID Connect provider configuration; takes precedence over Dex | [[04 - SSO in Argo CD]] |
| `oidc.tls.insecure.skip.verify` | `false` (only if `"true"`) | Skip TLS verification towards the OIDC provider | [[04 - SSO in Argo CD]] |
| `users.anonymous.enabled` | `false` (only if `"true"`) | Requests without a token proceed with empty claims, so only `policy.default` applies | [[02 - The RBAC Model and Policy Language]] |
| `users.session.duration` | `24h` | Lifetime of local-user session tokens | [[03 - Local Users, Accounts and API Tokens]] |
| `passwordPattern` | `^.{8,32}$` (`common.PasswordPatten`) | Regular expression new local passwords must match | [[03 - Local Users, Accounts and API Tokens]] |
| `admin.enabled` | `true` | `false` disables the built-in `admin` account | [[03 - Local Users, Accounts and API Tokens]] |
| `accounts.<name>` | none | Creates a local account; value is a comma-separated list of capabilities `login`, `apiKey` | [[03 - Local Users, Accounts and API Tokens]] |
| `accounts.<name>.enabled` | `true` | `false` disables the account | [[03 - Local Users, Accounts and API Tokens]] |
| `cluster.inClusterEnabled` | `true` (`false` only if `"false"`) | Allow destinations on `https://kubernetes.default.svc` | [[01 - Cluster Management and Credentials]] |

### Reconciliation and webhooks

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `timeout.reconciliation` | `120s` (`defaultAppResyncPeriod`) | Periodic refresh interval; passed to the controller and repo server as `ARGOCD_RECONCILIATION_TIMEOUT`, so it needs a restart; `0` disables periodic refresh | [[12 - Reconciliation Timing and Webhooks]] |
| `timeout.reconciliation.jitter` | `60s` (`defaultAppResyncPeriodJitter`) | Maximum random delay added to the periodic refresh (`ARGOCD_RECONCILIATION_JITTER`, controller restart) | [[12 - Reconciliation Timing and Webhooks]] |
| `timeout.hard.reconciliation` | `0` = off (`defaultAppHardResyncPeriod`) | Periodic hard refresh that also bypasses the manifest cache (`ARGOCD_HARD_RECONCILIATION_TIMEOUT`, controller restart) | [[12 - Reconciliation Timing and Webhooks]] |
| `webhook.maxPayloadSizeMB` | `50` | Maximum webhook payload, in MB | [[12 - Reconciliation Timing and Webhooks]] |
| `webhook.refresh.jitter` | `0` = off | Maximum random delay before a webhook-triggered refresh | [[12 - Reconciliation Timing and Webhooks]] |
| `webhook.refresh.jitter.threshold` | `10` | Jitter applies only when a webhook matches at least this many Applications | [[12 - Reconciliation Timing and Webhooks]] |

### Manifest generation and tools

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `kustomize.enable`, `helm.enable`, `jsonnet.enable` | `true` each; a non-empty value other than `"true"` disables | Turn a built-in tool off; plugins cannot be disabled (`GetEnabledSourceTypes`) | [[01 - Application Sources and Tool Detection]] |
| `kustomize.buildOptions` | `""` | Options appended to every `kustomize build`, split on whitespace | [[03 - Kustomize in Argo CD]] |
| `kustomize.path.<version>`, `kustomize.version.<version>` | none | Register another Kustomize binary for `spec.source.kustomize.version` | [[03 - Kustomize in Argo CD]] |
| `kustomize.buildOptions.<version>` | none | Parsed but not applied at v3.6.3 (see differences above) | [[03 - Kustomize in Argo CD]] |
| `helm.valuesFileSchemes` | `https,http` when the key is absent | URL schemes allowed for remote Helm value files; setting the key replaces the list | [[04 - Helm in Argo CD]] |

### Resource tracking, cache and diffing

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `application.resourceTrackingMethod` | `annotation` | `annotation`, `label` or `annotation+label` | [[04 - Resource Tracking]] |
| `application.instanceLabelKey` | `app.kubernetes.io/instance` (`common.LabelKeyAppInstance`) | Label key used by label-based tracking | [[04 - Resource Tracking]] |
| `installationID` | `""` | Added to the tracking annotation so several Argo CD instances can share a cluster | [[04 - Resource Tracking]] |
| `resource.exclusions` | none, plus the built-in exclusions (see differences above) | YAML list of `apiGroups`, `kinds`, `clusters` never watched or managed | [[06 - The Cluster Cache]] |
| `resource.inclusions` | none = everything | YAML list of the only types to watch | [[06 - The Cluster Cache]] |
| `resource.selectors` | none | Label selectors that narrow which objects of a type are watched | [[06 - The Cluster Cache]] |
| `resource.respectRBAC` | `""` = off | `normal` or `strict`: skip types the controller cannot list or watch; any other value is an error | [[06 - The Cluster Cache]] |
| `resource.ignoreResourceUpdatesEnabled` | `true` | Apply `ignoreResourceUpdates` rules to cluster cache events | [[06 - The Cluster Cache]] |
| `resource.manifest.compression.enabled` | `false` | Store manifests in the cluster cache compressed | [[06 - The Cluster Cache]] |
| `resource.manifest.storage` | `json` (unknown values also `json`) | Serialization for cached manifests: `json`, `jsoniter`, `msgpack` (`gitops-engine/pkg/cache/manifest_codec.go`) | [[06 - The Cluster Cache]] |
| `resource.manifest.compression` | `gzip-bestspeed` (`gzip` is an alias; unknown values fall back to it) | `gzip-default`, `gzip-bestspeed`, `s2-encode`, `s2-encodebetter`, `zlib`, `none` | [[06 - The Cluster Cache]] |
| `resource.compareoptions` | `ignoreAggregatedRoles: false`, `ignoreResourceStatusField: all`, `ignoreDifferencesOnResourceUpdates: true` (`GetDefaultDiffOptions`) | Global diff options; `ignoreResourceStatusField` takes `all`, `crd` or `none` | [[02 - How Diffing Works]] |
| `resource.customizations` | none | One YAML map of overrides per `group/Kind` (older single-key form) | [[03 - Diff Customization and ignoreDifferences]] |
| `resource.customizations.<type>.<group_kind>` | none | Split-key overrides; `<type>` is `health`, `actions`, `ignoreDifferences`, `ignoreResourceUpdates`, `knownTypeFields` or `useOpenLibs`; `<group_kind>` is `group_Kind`, `Kind`, or `all` for every kind | [[09 - Health Assessment and Lua Health Checks]], [[10 - Resource Actions]], [[03 - Diff Customization and ignoreDifferences]] |
| `globalProjects` | none | YAML list of `{projectName, labelSelector}`; matching projects inherit that project's restrictions | [[01 - AppProjects]] |

### RBAC and sync behaviour

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `server.rbac.disableApplicationFineGrainedRBACInheritance` | `true` | Permissions on an Application do not extend to its resources unless granted explicitly | [[02 - The RBAC Model and Policy Language]] |
| `server.rbac.rollback.enforce.enable` | `false` | Use a dedicated `rollback` action instead of `sync` for rollbacks | [[02 - The RBAC Model and Policy Language]] |
| `application.sync.requireOverridePrivilegeForRevisionSync` | `false` | Syncing to a revision other than the spec's needs `override` | [[02 - The RBAC Model and Policy Language]] |
| `application.sync.impersonation.enabled` (**Beta**) | `false` (only if `"true"`) | Sync with the service account from `destinationServiceAccounts` | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `application.sync.impersonation.enforced` | `true` (`false` only if `"false"`) | With impersonation on, refuse syncs when no service account matches | [[06 - Sync Impersonation and Multi-Tenant Designs]] |

### UI, links, terminal and extensions

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `statusbadge.enabled` | `false` (only if `"true"`) | Serve status badges without authentication | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `statusbadge.url` | `""` | Root URL used in badge links | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ui.cssurl` | `""` | Extra CSS for the UI | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ui.bannercontent`, `ui.bannerurl` | `""` | Banner text and link | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ui.bannerpermanent` | `false` | Banner cannot be closed | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ui.bannerposition` | `""` (the docs say the UI then uses `top`) | `top`, `bottom` or `both` | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ui.view.resources.disabled` | `false` | Hide the managed Resources view | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ui.loginButtonText` | `""` | Label of the SSO login button | [[04 - SSO in Argo CD]] |
| `help.chatUrl`, `help.chatText` | `""`, `Chat now!` | Chat link in the UI help | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `help.download.<os-arch>` | none | Download URLs for other CLI builds (`darwin-amd64`, `darwin-arm64`, `windows-amd64`, `linux-amd64`, `linux-arm64`, `linux-ppc64le`, `linux-s390x`) | [[08 - CI Integration and the argocd CLI]] |
| `application.links`, `project.links`, `resource.links` | none | Deep links: `url`, `title`, optional `description`, `icon.class`, `if` | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `application.allowedNodeLabels` | none | Node labels shown in the pod view | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `resource.customLabels` | none | Comma-separated labels shown in resource node info | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `resource.sensitive.mask.annotations` | none | Comma-separated annotation keys masked like Secret data | [[01 - Argo CD Security Model and Hardening]] |
| `resource.includeEventLabelKeys`, `resource.excludeEventLabelKeys` | none | Labels copied from Application or project onto Kubernetes events (globs allowed) | [[04 - Logs, Tracing and Observability]] |
| `server.maxPodLogsToRender` | `10` | Maximum pods whose logs the UI renders at once | [[04 - Logs, Tracing and Observability]] |
| `exec.enabled` | `false` (only if `"true"`) | Enable the web terminal | [[05 - The Web-Based Terminal]] |
| `exec.shells` | `bash,sh,powershell,cmd` | Shells tried in order | [[05 - The Web-Based Terminal]] |
| `extension.config`, `extension.config.<name>` (**Beta**) | none | Proxy extension backends | [[03 - UI Extensions and Proxy Extensions]] |
| `ga.trackingid` | `""` | Google Analytics tracking ID | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| `ga.anonymizeusers` | `true` (`false` only if `"false"`) | Hash user IDs sent to Google Analytics | [[04 - Deep Links, External URLs, Badges and UI Customization]] |

### Source Hydrator (Beta)

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `sourceHydrator.commitMessageTemplate` | built-in `CommitMessageTemplate` (`{{.metadata.drySha \| trunc 7}}: {{ .metadata.subject }}` plus body) | Go template for hydrated commit messages | [[09 - The Source Hydrator]] |
| `sourceHydrator.readmeMessageTemplate` | `DefaultManifestHydrationReadmeTemplate` | Template of the `README.md` written next to hydrated manifests | [[09 - The Source Hydrator]] |
| `commit.author.name` | `""` here; the commit server uses `Argo CD` when empty (`commitserver/commit/commit.go`) | Author name of hydrated commits | [[08 - The Commit Server]] |
| `commit.author.email` | `""` here; the commit server uses `argo-cd@example.com` when empty | Author email of hydrated commits | [[08 - The Commit Server]] |

## argocd-secret

| Key | Default | Meaning | Chapter |
|---|---|---|---|
| `server.secretkey` | Generated by the API server at start-up if missing (`InitializeSettings`) | Key that signs Argo CD-issued JWTs; changing it invalidates every session and token | [[03 - Local Users, Accounts and API Tokens]] |
| `tls.crt`, `tls.key` | Self-signed pair generated if missing and the server is not insecure | API server certificate; the Secret `argocd-server-tls` takes precedence when present | [[03 - The API Server]] |
| `admin.password` | Generated on first start; the plain value is also written to `argocd-initial-admin-secret` key `password` | bcrypt hash of the `admin` password | [[03 - Local Users, Accounts and API Tokens]] |
| `admin.passwordMtime` | Set on password change | Tokens issued before this time are rejected | [[03 - Local Users, Accounts and API Tokens]] |
| `admin.tokens` | Written by the API server | Token list of `admin` | [[03 - Local Users, Accounts and API Tokens]] |
| `accounts.<name>.password`, `accounts.<name>.passwordMtime`, `accounts.<name>.tokens` | Written by the API server | Same, for local accounts | [[03 - Local Users, Accounts and API Tokens]] |
| `webhook.github.secret`, `webhook.gitlab.secret`, `webhook.bitbucket.uuid`, `webhook.bitbucketserver.secret`, `webhook.gogs.secret`, `webhook.harbor.secret`, `webhook.dockerhub.secret` | `""` | Shared secrets that authenticate Git and registry webhooks; an empty secret means the provider's payloads are not verified | [[12 - Reconciliation Timing and Webhooks]] |
| `webhook.azuredevops.username`, `webhook.azuredevops.password` | `""` | Basic-auth credentials for Azure DevOps webhooks | [[12 - Reconciliation Timing and Webhooks]] |
| any other key | none | Referenced from `argocd-cm` as `$<key>`; keys in other labelled Secrets are referenced as `$<secret-name>:<key>` | [[09 - Configuration Surfaces]] |

## argocd-rbac-cm

Read only by the API server, through its own informer, and reloaded on each change (`util/rbac/rbac.go`).

| Key | Default (code) | Meaning | Chapter |
|---|---|---|---|
| `policy.csv` | `""` | Casbin policy lines (`p` and `g`) added to the built-in policy that defines `role:readonly` and `role:admin` | [[02 - The RBAC Model and Policy Language]] |
| `policy.<anything>.csv` | none | Extra policy appended after `policy.csv`, in sorted key order (`PolicyCSV`) | [[02 - The RBAC Model and Policy Language]] |
| `policy.default` | `""` = no default role | Role every request is also checked against | [[02 - The RBAC Model and Policy Language]] |
| `scopes` | `[groups]` (`rbac.DefaultScopes`) | YAML list of token claims treated as groups | [[04 - SSO in Argo CD]] |
| `policy.matchMode` | `glob` (any value other than `regex`) | `glob` or `regex` matching of policy objects | [[02 - The RBAC Model and Policy Language]] |

## argocd-cmd-params-cm

Each key is passed to one or more workloads as an environment variable through `configMapKeyRef` with `optional: true` in the install manifests (`manifests/install.yaml`, `manifests/install-with-hydrator.yaml`). The table lists that variable and the default from the flag definition. A key you add has no effect until the pod restarts.

### Shared keys

| Key | Read by (env var) | Default (code) | Meaning | Chapter |
|---|---|---|---|---|
| `repo.server` | controller, API server, ApplicationSet controller (`ARGOCD_APPLICATION_CONTROLLER_REPO_SERVER`, `ARGOCD_SERVER_REPO_SERVER`, `ARGOCD_APPLICATIONSET_CONTROLLER_REPO_SERVER`) | `argocd-repo-server:8081` | Repo server address | [[04 - The Repo Server]] |
| `commit.server` | controller (`ARGOCD_APPLICATION_CONTROLLER_COMMIT_SERVER`) | `argocd-commit-server:8086` | Commit server address | [[08 - The Commit Server]] |
| `redis.server` | controller, API server, repo server (`REDIS_SERVER`) | `""`, which falls back to `argocd-redis:6379` when no Sentinel is set | Redis address | [[07 - Redis and the Caching Layers]] |
| `redis.sentinel.hosts`, `redis.sentinel.master` | same (`REDIS_SENTINEL_HOSTS`, `REDIS_SENTINEL_MASTER`) | none, `master` | Redis Sentinel endpoints and master name | [[07 - Redis and the Caching Layers]] |
| `redis.compression` | same (`REDIS_COMPRESSION`) | `gzip` | `gzip` or `none` | [[07 - Redis and the Caching Layers]] |
| `redis.db` | same (`REDISDB`) | `0` | Redis database number | [[07 - Redis and the Caching Layers]] |
| `redis.key.prefix` | same (`ARGOCD_REDIS_KEY_PREFIX`) | `""` | Prefix for cache keys when installations share one Redis | [[07 - Redis and the Caching Layers]] |
| `hydrator.enabled` (**Beta**) | controller, API server (`ARGOCD_HYDRATOR_ENABLED`) | `false` | Turn on the Source Hydrator | [[09 - The Source Hydrator]] |
| `application.namespaces` (**Beta**) | controller, API server, notifications controller (`ARGOCD_APPLICATION_NAMESPACES`) | none | Extra namespaces (globs) where Applications may live | [[05 - Applications in Any Namespace]] |
| `log.format.timestamp` | controller, repo server, ApplicationSet controller, commit server, notifications controller, Dex (`ARGOCD_LOG_FORMAT_TIMESTAMP`); not wired into the API server manifest | `""` = RFC 3339 | Go time layout for log timestamps | [[04 - Logs, Tracing and Observability]] |
| `otlp.address` | controller, API server, repo server (`ARGOCD_<COMPONENT>_OTLP_ADDRESS`) | `""` = tracing off | OpenTelemetry collector address | [[04 - Logs, Tracing and Observability]] |
| `otlp.insecure` | same (`..._OTLP_INSECURE`) | `true` | Plaintext connection to the collector | [[04 - Logs, Tracing and Observability]] |
| `otlp.headers`, `otlp.attrs` | same (`..._OTLP_HEADERS`, `..._OTLP_ATTRS`) | none | Extra headers and span attributes | [[04 - Logs, Tracing and Observability]] |
| `otlp.sample.ratio` | same (`..._OTLP_SAMPLE_RATIO`) | `1.0` | Fraction of traces sampled | [[04 - Logs, Tracing and Observability]] |

### Keys repeated per component

These keys exist with the prefix `controller.`, `server.`, `reposerver.`, `applicationsetcontroller.`, `commitserver.`, `notificationscontroller.` or `dexserver.` as listed.

| Key pattern | Prefixes | Env var | Default (code) | Meaning | Chapter |
|---|---|---|---|---|---|
| `<p>.log.format`, `<p>.log.level` | all seven | `ARGOCD_<COMPONENT>_LOGFORMAT`, `..._LOGLEVEL` (API server: `ARGOCD_SERVER_LOG_LEVEL`) | `json`, `info` | Log format and level | [[04 - Logs, Tracing and Observability]] |
| `<p>.grpc.enable.txt.service.config` | controller, server, reposerver, applicationsetcontroller, commitserver | `GRPC_ENABLE_TXT_SERVICE_CONFIG` (read by gRPC itself) | `false`, set by `ENV GRPC_ENABLE_TXT_SERVICE_CONFIG=false` in the `Dockerfile` | DNS TXT lookups for gRPC service config | [[02 - Upgrades and Breaking Changes]] |
| `<p>.k8s.client.qps` | controller, server, applicationsetcontroller | `ARGOCD_K8S_CLIENT_QPS` | `50` (`K8sClientConfigQPS`, `pkg/apis/application/v1alpha1/cluster_constants.go`) | Kubernetes client QPS, applied by `SetK8SConfigDefaults` | [[06 - Performance Tuning]] |
| `<p>.k8s.client.burst` | same | `ARGOCD_K8S_CLIENT_BURST` | twice the QPS, `100` | Kubernetes client burst | [[06 - Performance Tuning]] |
| `<p>.k8s.client.max.idle.connections` | same | `ARGOCD_K8S_CLIENT_MAX_IDLE_CONNECTIONS` | `500` | Idle connections in the client transport | [[06 - Performance Tuning]] |
| `<p>.k8s.tcp.timeout`, `<p>.k8s.tcp.keepalive` | same | `ARGOCD_K8S_TCP_TIMEOUT`, `ARGOCD_K8S_TCP_KEEPALIVE` | `30s`, `30s` | Dial timeout and keep-alive towards API servers | [[06 - Performance Tuning]] |
| `<p>.k8s.tls.handshake.timeout` | same | `ARGOCD_K8S_TLS_HANDSHAKE_TIMEOUT` | `10s` | TLS handshake timeout | [[06 - Performance Tuning]] |
| `<p>.k8s.tcp.idle.timeout` | same | `ARGOCD_K8S_TCP_IDLE_TIMEOUT` | `5m` | Idle connection timeout | [[06 - Performance Tuning]] |
| `<p>.k8sclient.retry.max` | controller, server | `ARGOCD_K8SCLIENT_RETRY_MAX` | `0` = no retries | Retries per Kubernetes request | [[06 - Performance Tuning]] |
| `<p>.k8sclient.retry.base.backoff` | controller, server | `ARGOCD_K8SCLIENT_RETRY_BASE_BACKOFF` | `100` (ms) | First retry backoff, doubled each retry | [[06 - Performance Tuning]] |
| `<p>.repo.server.timeout.seconds` | controller, server, applicationsetcontroller | `ARGOCD_<COMPONENT>_REPO_SERVER_TIMEOUT_SECONDS` | `60` | Repo server RPC timeout | [[04 - The Repo Server]] |
| `<p>.repo.server.plaintext` | controller, server, applicationsetcontroller, notificationscontroller | `..._REPO_SERVER_PLAINTEXT` | `false` | No TLS to the repo server | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.repo.server.strict.tls` | controller, server, applicationsetcontroller | `..._REPO_SERVER_STRICT_TLS` | `false` | Verify the repo server certificate | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.repo.server.ca.cert.path` | controller, server, applicationsetcontroller, notificationscontroller | `ARGOCD_<PREFIX>_REPO_SERVER_CA_CERT_PATH` | `""` | CA for the repo server certificate | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.repo.server.client.cert.path`, `<p>.repo.server.client.cert.key.path` | same | `..._REPO_SERVER_CLIENT_CERT_PATH`, `..._CLIENT_CERT_KEY_PATH` | `/app/config/reposerver/mtls/client.crt`, `/app/config/reposerver/mtls/client.key`; skipped if the files do not exist (`AddClientTLSFlagsToCmdWithPrefix`, `util/tls/tls.go`) | Client certificate for mutual TLS to the repo server | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.tls.minversion`, `<p>.tls.maxversion` | server, reposerver | `ARGOCD_TLS_MIN_VERSION`, `ARGOCD_TLS_MAX_VERSION` | `1.2`, `1.3` | TLS versions offered | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.tls.ciphers` | server, reposerver | `ARGOCD_TLS_CIPHERS` | `TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384` | Cipher suites | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.tls.curvepreferences` | server, reposerver | `ARGOCD_TLS_CURVE_PREFERENCES` | `""` = Go defaults | TLS curves | [[01 - Argo CD Security Model and Hardening]] |
| `<p>.default.cache.expiration` | controller, server, reposerver | `ARGOCD_DEFAULT_CACHE_EXPIRATION` | `24h` | Default Redis cache entry lifetime | [[07 - Redis and the Caching Layers]] |
| `<p>.app.state.cache.expiration` | controller, server | `ARGOCD_APP_STATE_CACHE_EXPIRATION` | `1h` | Lifetime of cached app state (resource tree, managed resources) | [[07 - Redis and the Caching Layers]] |
| `<p>.profile.enabled` | controller, server, reposerver, applicationsetcontroller | Not an env var: mounted as file `profiler.enabled` and read on each request (`util/profile/profile.go`) | off | Enable `/debug/pprof` endpoints | [[06 - Performance Tuning]] |

### Application controller

| Key | Env var | Default (code) | Meaning | Chapter |
|---|---|---|---|---|
| `controller.status.processors` | `ARGOCD_APPLICATION_CONTROLLER_STATUS_PROCESSORS` | `20` | Workers for refresh and comparison | [[06 - Performance Tuning]] |
| `controller.operation.processors` | `..._OPERATION_PROCESSORS` | `10` | Workers for sync operations | [[06 - Performance Tuning]] |
| `controller.hydration.processors` | `..._HYDRATION_PROCESSORS` | `5` | Workers for the Source Hydrator | [[09 - The Source Hydrator]] |
| `controller.kubectl.parallelism.limit` | `..._KUBECTL_PARALLELISM_LIMIT` | `20`; below 1 = no limit | Concurrent cluster operations during sync | [[06 - Performance Tuning]] |
| `controller.self.heal.timeout.seconds` | `..._SELF_HEAL_TIMEOUT_SECONDS` | `0` | Fixed delay between self-heal attempts, used only when `controller.self.heal.backoff.timeout.seconds` is `0` (backoff off) | [[07 - Automated Sync, Self-Heal and Prune]] |
| `controller.self.heal.backoff.timeout.seconds` | `..._SELF_HEAL_BACKOFF_TIMEOUT_SECONDS` | `2` | First self-heal backoff; non-zero turns on the exponential backoff (on by default) | [[07 - Automated Sync, Self-Heal and Prune]] |
| `controller.self.heal.backoff.factor` | `..._SELF_HEAL_BACKOFF_FACTOR` | `3` | Backoff multiplier | [[07 - Automated Sync, Self-Heal and Prune]] |
| `controller.self.heal.backoff.cap.seconds` | `..._SELF_HEAL_BACKOFF_CAP_SECONDS` | `300` | Backoff cap | [[07 - Automated Sync, Self-Heal and Prune]] |
| `controller.self.heal.backoff.cooldown.seconds` | `..._SELF_HEAL_BACKOFF_COOLDOWN_SECONDS` | `330` | Parsed but unused; documented as deprecated | [[07 - Automated Sync, Self-Heal and Prune]] |
| `controller.sync.timeout.seconds` | `ARGOCD_APPLICATION_CONTROLLER_SYNC_TIMEOUT` | `0` = no timeout | Terminate syncs running longer | [[06 - Sync Phases, Waves and Hooks]] |
| `controller.sync.wave.delay.seconds` | `ARGOCD_SYNC_WAVE_DELAY` | `2` (`delayBetweenSyncWaves`, `controller/sync.go`) | Pause between sync waves | [[06 - Sync Phases, Waves and Hooks]] |
| `controller.diff.server.side` | `ARGOCD_APPLICATION_CONTROLLER_SERVER_SIDE_DIFF` | `false` | Server-side diff for every Application | [[02 - How Diffing Works]] |
| `controller.ignore.normalizer.jq.timeout` | `ARGOCD_IGNORE_NORMALIZER_JQ_TIMEOUT` | `0` = built-in `1s` | Timeout for `jqPathExpressions` | [[03 - Diff Customization and ignoreDifferences]] |
| `controller.resource.health.persist` | `..._PERSIST_RESOURCE_HEALTH` | `false` | Store per-resource health in `status.resources` | [[09 - Health Assessment and Lua Health Checks]] |
| `controller.repo.error.grace.period.seconds` | `ARGOCD_REPO_ERROR_GRACE_PERIOD_SECONDS` | `180` (resync 120 + jitter 60) | Ignore consecutive repo server errors for this long | [[06 - Performance Tuning]] |
| `controller.sharding.algorithm` | `ARGOCD_CONTROLLER_SHARDING_ALGORITHM` | `legacy`; `round-robin` and `consistent-hashing` are **Alpha** | Cluster-to-shard assignment | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |
| `controller.cluster.cache.batch.events.processing` | `ARGOCD_CLUSTER_CACHE_BATCH_EVENTS_PROCESSING` | `true` | Process cluster watch events in batches | [[06 - The Cluster Cache]] |
| `controller.cluster.cache.events.processing.interval` | `ARGOCD_CLUSTER_CACHE_EVENTS_PROCESSING_INTERVAL` | `100ms` | Batch interval | [[06 - The Cluster Cache]] |
| `controller.metrics.cache.expiration` | `..._METRICS_CACHE_EXPIRATION` | `0` = off | Expire cached Prometheus metrics | [[03 - Argo CD Metrics and Alerting]] |
| `controller.metrics.application.labels` | `..._METRICS_APPLICATION_LABELS` | none | Application labels exported in `argocd_app_labels` | [[03 - Argo CD Metrics and Alerting]] |
| `controller.metrics.application.conditions` | `..._METRICS_APPLICATION_CONDITIONS` | none | Conditions exported as a metric | [[03 - Argo CD Metrics and Alerting]] |
| `controller.metrics.cluster.labels` | `..._METRICS_CLUSTER_LABELS` | none | Cluster labels exported in `argocd_cluster_labels` | [[03 - Argo CD Metrics and Alerting]] |

### API server

| Key | Env var | Default (code) | Meaning | Chapter |
|---|---|---|---|---|
| `server.insecure` | `ARGOCD_SERVER_INSECURE` | `false` | Serve without TLS (for TLS termination in front) | [[03 - The API Server]] |
| `server.listen.address` | `ARGOCD_SERVER_LISTEN_ADDRESS` | `0.0.0.0` | Listen address | [[03 - The API Server]] |
| `server.metrics.listen.address` | `ARGOCD_SERVER_METRICS_LISTEN_ADDRESS` | no effect (see differences above) | Intended metrics listen address | [[03 - The API Server]] |
| `server.basehref` | `ARGOCD_SERVER_BASEHREF` | `/` | Base href of the UI behind a path prefix | [[03 - The API Server]] |
| `server.rootpath` | `ARGOCD_SERVER_ROOTPATH` | `""` | Path prefix the server serves under | [[03 - The API Server]] |
| `server.staticassets` | `ARGOCD_SERVER_STATIC_ASSETS` | `/shared/app` | UI assets directory | [[03 - The API Server]] |
| `server.disable.auth` | `ARGOCD_SERVER_DISABLE_AUTH` | `false` | Disable authentication and RBAC entirely | [[01 - Argo CD Security Model and Hardening]] |
| `server.disable.swagger.ui` | `ARGOCD_SERVER_DISABLE_SWAGGER_UI` | `false` | Hide `/swagger-ui` | [[03 - The API Server]] |
| `server.enable.gzip` | `ARGOCD_SERVER_ENABLE_GZIP` | `true` | Compress HTTP responses | [[03 - The API Server]] |
| `server.x.frame.options` | `ARGOCD_SERVER_X_FRAME_OPTIONS` | `sameorigin` | `X-Frame-Options` header; an empty value falls back to the default | [[01 - Argo CD Security Model and Hardening]] |
| `server.content.security.policy` | `ARGOCD_SERVER_CONTENT_SECURITY_POLICY` | `frame-ancestors 'self';` | `Content-Security-Policy` header; an empty value falls back to the default | [[01 - Argo CD Security Model and Hardening]] |
| `server.api.content.types` | `ARGOCD_API_CONTENT_TYPES` | `application/json`; empty allows all | Content types accepted on non-GET API requests | [[01 - Argo CD Security Model and Hardening]] |
| `server.http.cookie.maxnumber` | `ARGOCD_MAX_COOKIE_NUMBER` | `20` | Chunks a large auth cookie may be split into | [[03 - The API Server]] |
| `server.sync.replace.allowed` | `ARGOCD_SYNC_WITH_REPLACE_ALLOWED` | `true` | Allow users to request replace syncs | [[05 - Sync Options]] |
| `server.webhook.parallelism.limit` | `ARGOCD_SERVER_WEBHOOK_PARALLELISM_LIMIT` | `50` | Concurrent webhook requests | [[12 - Reconciliation Timing and Webhooks]] |
| `server.webhook.refresh.workers` | `ARGOCD_SERVER_WEBHOOK_REFRESH_WORKERS` | `20` | Workers issuing webhook-triggered refreshes | [[12 - Reconciliation Timing and Webhooks]] |
| `server.glob.cache.size` | `ARGOCD_SERVER_GLOB_CACHE_SIZE` | `10000` | Compiled glob patterns cached for RBAC | [[02 - The RBAC Model and Policy Language]] |
| `server.connection.status.cache.expiration` | `ARGOCD_SERVER_CONNECTION_STATUS_CACHE_EXPIRATION` | `1h` | Cached cluster and repository connection status | [[07 - Redis and the Caching Layers]] |
| `server.oidc.cache.expiration` | `ARGOCD_SERVER_OIDC_CACHE_EXPIRATION` | `3m` | Cached OIDC state | [[04 - SSO in Argo CD]] |
| `server.dex.server` | `ARGOCD_SERVER_DEX_SERVER` | `argocd-dex-server:5556` (see differences above) | Dex address | [[04 - SSO in Argo CD]] |
| `server.dex.server.plaintext`, `server.dex.server.strict.tls` | `ARGOCD_SERVER_DEX_SERVER_PLAINTEXT`, `..._STRICT_TLS` | `false`, `false` | TLS towards Dex | [[04 - SSO in Argo CD]] |
| `server.enable.proxy.extension` (**Beta**) | `ARGOCD_SERVER_ENABLE_PROXY_EXTENSION` | `false` | Enable proxy extensions | [[03 - UI Extensions and Proxy Extensions]] |

### Repo server

| Key | Env var | Default (code) | Meaning | Chapter |
|---|---|---|---|---|
| `reposerver.listen.address` | `ARGOCD_REPO_SERVER_LISTEN_ADDRESS` | `0.0.0.0` | gRPC listen address | [[04 - The Repo Server]] |
| `reposerver.metrics.listen.address` | `ARGOCD_REPO_SERVER_LISTEN_METRICS_ADDRESS` | no effect (see differences above) | Intended metrics listen address | [[04 - The Repo Server]] |
| `reposerver.disable.tls` | `ARGOCD_REPO_SERVER_DISABLE_TLS` | `false` | Serve gRPC without TLS | [[01 - Argo CD Security Model and Hardening]] |
| `reposerver.client.ca.path` | `ARGOCD_REPO_SERVER_CLIENT_CA_PATH` | `/app/config/reposerver/mtls/client-ca.crt`; mutual TLS skipped if absent | CA for client certificates | [[01 - Argo CD Security Model and Hardening]] |
| `reposerver.parallelism.limit` | `ARGOCD_REPO_SERVER_PARALLELISM_LIMIT` | `0` = no limit | Concurrent manifest generations | [[05 - Manifest Generation at Scale]] |
| `reposerver.repo.cache.expiration` | `ARGOCD_REPO_CACHE_EXPIRATION` | `24h` | Lifetime of manifests, app details and revision metadata in Redis | [[07 - Redis and the Caching Layers]] |
| `reposerver.revision.cache.lock.timeout` | `ARGOCD_REVISION_CACHE_LOCK_TIMEOUT` | `10s`; `0` disables | Lock that deduplicates requests for one revision | [[04 - The Repo Server]] |
| `reposerver.git.request.timeout` | `ARGOCD_GIT_REQUEST_TIMEOUT` | `15s` | Timeout of Git HTTP requests | [[04 - The Repo Server]] |
| `reposerver.git.lsremote.parallelism.limit` | `ARGOCD_GIT_LS_REMOTE_PARALLELISM_LIMIT` | `0` = no limit | Concurrent `ls-remote` calls | [[05 - Manifest Generation at Scale]] |
| `reposerver.enable.git.submodule` | `ARGOCD_GIT_MODULES_ENABLED` | `true` | Fetch submodules | [[04 - The Repo Server]] |
| `reposerver.enable.builtin.git.config` | `ARGOCD_REPO_SERVER_ENABLE_BUILTIN_GIT_CONFIG` | `true` | Git options the repo server needs | [[04 - The Repo Server]] |
| `reposerver.include.hidden.directories` | `ARGOCD_REPO_SERVER_INCLUDE_HIDDEN_DIRECTORIES` | `false` | Include dot-directories when listing directories for the ApplicationSet Git and OCI directory generators (`GetGitDirectories`, `GetOciDirectories`) | [[02 - List, Cluster and Git Generators]] |
| `reposerver.allow.oob.symlinks` | `ARGOCD_REPO_SERVER_ALLOW_OUT_OF_BOUNDS_SYMLINKS` | `false` | Allow symlinks pointing outside the repository | [[04 - Threat Model - Repo Server and Manifest Generation]] |
| `reposerver.max.combined.directory.manifests.size` | `..._MAX_COMBINED_DIRECTORY_MANIFESTS_SIZE` | `10M` | Cap on manifest bytes in one directory source | [[02 - Directories and Jsonnet]] |
| `reposerver.streamed.manifest.max.tar.size` | `..._STREAMED_MANIFEST_MAX_TAR_SIZE` | `100M` | Cap on archives streamed to `GenerateManifestWithFiles` (for example `argocd app diff --local --server-side-generate`) | [[04 - The Repo Server]] |
| `reposerver.streamed.manifest.max.extracted.size` | `..._STREAMED_MANIFEST_MAX_EXTRACTED_SIZE` | `1G` | Cap after extraction | [[04 - The Repo Server]] |
| `reposerver.helm.manifest.max.extracted.size` | `..._HELM_MANIFEST_MAX_EXTRACTED_SIZE` | `1G` | Cap on extracted Helm charts | [[04 - Helm in Argo CD]] |
| `reposerver.disable.helm.manifest.max.extracted.size` | `..._DISABLE_HELM_MANIFEST_MAX_EXTRACTED_SIZE` | `false` | Turn that cap off | [[04 - Helm in Argo CD]] |
| `reposerver.helm.user.agent` | `ARGOCD_HELM_USER_AGENT` | `""` = built-in agent | User-Agent for Helm index and OCI tag requests | [[04 - Helm in Argo CD]] |
| `reposerver.oci.manifest.max.extracted.size` | `..._OCI_MANIFEST_MAX_EXTRACTED_SIZE` | `1G` | Cap on extracted OCI artifacts | [[05 - OCI Sources]] |
| `reposerver.disable.oci.manifest.max.extracted.size` | `..._DISABLE_OCI_MANIFEST_MAX_EXTRACTED_SIZE` | `false` | Turn that cap off | [[05 - OCI Sources]] |
| `reposerver.oci.layer.media.types` | `ARGOCD_REPO_SERVER_OCI_LAYER_MEDIA_TYPES` | `application/vnd.oci.image.layer.v1.tar`, `application/vnd.oci.image.layer.v1.tar+gzip`, `application/vnd.cncf.helm.chart.content.v1.tar+gzip` | Allowed OCI layer media types | [[05 - OCI Sources]] |
| `reposerver.plugin.tar.exclusions` | `ARGOCD_REPO_SERVER_PLUGIN_TAR_EXCLUSIONS` | none (`;`-separated globs) | Files left out of the tarball sent to plugins | [[07 - Config Management Plugins]] |
| `reposerver.plugin.use.manifest.generate.paths` | `..._PLUGIN_USE_MANIFEST_GENERATE_PATHS` | `false` | Send only `manifest-generate-paths` files to plugins | [[07 - Config Management Plugins]] |
| `reposerver.grpc.max.size` | `ARGOCD_GRPC_MAX_SIZE_MB` | `100` (MB, `MaxGRPCMessageSize`, `reposerver/apiclient/clientset.go`) | Maximum gRPC message size in the repo server process | [[05 - Manifest Generation at Scale]] |

### ApplicationSet controller

| Key | Env var | Default (code) | Meaning | Chapter |
|---|---|---|---|---|
| `applicationsetcontroller.namespaces` | `ARGOCD_APPLICATIONSET_CONTROLLER_NAMESPACES` | none = controller namespace only | Extra namespaces (globs) to watch | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.policy` | `..._POLICY` | `""` (ApplicationSets default to `sync`) | Controller-wide policy: `sync`, `create-only`, `create-update`, `create-delete` | [[06 - Controlling Resource Modification and Deletion]] |
| `applicationsetcontroller.enable.policy.override` | `..._ENABLE_POLICY_OVERRIDE` | `true` when `policy` is empty, else `false` | Let ApplicationSets override the policy | [[06 - Controlling Resource Modification and Deletion]] |
| `applicationsetcontroller.concurrent.reconciliations.max` | `..._CONCURRENT_RECONCILIATIONS` | `10` | ApplicationSets reconciled in parallel | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.requeue.after` | `..._REQUEUE_AFTER` | `3m` (`DefaultRequeueAfter`) | Default requeue interval for polling generators | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.enable.leader.election` | `..._ENABLE_LEADER_ELECTION` | `false` | Leader election between replicas | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.dryrun` | `..._DRY_RUN` | `false` | Send every write as a dry run | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.debug` | `..._DEBUG` | `false` | Debug logging, overrides `log.level` | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.enable.progressive.syncs` (**Beta**) | `..._ENABLE_PROGRESSIVE_SYNCS` | `false` | Enable `spec.strategy` | [[07 - Progressive Syncs]] |
| `applicationsetcontroller.enable.scm.providers` | `..._ENABLE_SCM_PROVIDERS` | `true` | SCM provider and pull request generators | [[08 - ApplicationSet Security]] |
| `applicationsetcontroller.allowed.scm.providers` | `..._ALLOWED_SCM_PROVIDERS` | none = all | Allow-list of custom SCM API URLs | [[08 - ApplicationSet Security]] |
| `applicationsetcontroller.enable.tokenref.strict.mode` | `..._TOKENREF_STRICT_MODE` | `false` | Require the `scm-creds` label on referenced Secrets | [[08 - ApplicationSet Security]] |
| `applicationsetcontroller.scm.root.ca.path` | `..._SCM_ROOT_CA_PATH` | `""` | CA bundle for self-hosted SCM servers | [[08 - ApplicationSet Security]] |
| `applicationsetcontroller.enable.new.git.file.globbing` | `..._ENABLE_NEW_GIT_FILE_GLOBBING` | `false` | New glob semantics in the Git file generator | [[02 - List, Cluster and Git Generators]] |
| `applicationsetcontroller.enable.git.submodule` | `ARGOCD_GIT_MODULES_ENABLED` | `true` | Fetch submodules in Git generators | [[02 - List, Cluster and Git Generators]] |
| `applicationsetcontroller.enable.github.api.metrics` | `..._ENABLE_GITHUB_API_METRICS` | `false` | Metrics for GitHub API calls | [[03 - Argo CD Metrics and Alerting]] |
| `applicationsetcontroller.global.preserved.annotations`, `.labels` | `..._GLOBAL_PRESERVED_ANNOTATIONS`, `..._LABELS` | none | Keys never overwritten on generated Applications | [[06 - Controlling Resource Modification and Deletion]] |
| `applicationsetcontroller.status.max.resources.count` | `..._MAX_RESOURCES_STATUS_COUNT` | `5000` | Cap on `status.resources` | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.webhook.parallelism.limit` | `..._WEBHOOK_PARALLELISM_LIMIT` | `50` | Concurrent webhook requests | [[01 - ApplicationSet Controller Architecture]] |
| `applicationsetcontroller.wq.bucket.size`, `.wq.bucket.qps` | `..._WORKQUEUE_BUCKET_SIZE`, `..._BUCKET_QPS` | `500`, `MaxFloat64` (bucket limiter off) | Work queue token bucket | [[06 - Performance Tuning]] |
| `applicationsetcontroller.wq.basedelay.ns`, `.wq.maxdelay.ns` | `..._WORKQUEUE_BASE_DELAY_NS`, `..._MAX_DELAY_NS` | 1 ms, 1000 s | Per-item backoff bounds | [[06 - Performance Tuning]] |
| `applicationsetcontroller.wq.backoff.factor`, `.wq.cooldown.ns` | `..._WORKQUEUE_BACKOFF_FACTOR`, `..._FAILURE_COOLDOWN_NS` | `1.5`, `0` (per-item limiter off) | Per-item backoff factor and cooldown | [[06 - Performance Tuning]] |

### Commit server, notifications controller and Dex

| Key | Env var | Default (code) | Meaning | Chapter |
|---|---|---|---|---|
| `commitserver.listen.address`, `commitserver.metrics.listen.address` | `ARGOCD_COMMIT_SERVER_LISTEN_ADDRESS`, `..._METRICS_LISTEN_ADDRESS` | `0.0.0.0`, `0.0.0.0` | Listen addresses | [[08 - The Commit Server]] |
| `commitserver.signing.key.path` | `ARGOCD_COMMIT_SERVER_SIGNING_KEY_PATH` | `""` | GPG private key for hydrated commits; setting it turns signing on | [[08 - The Commit Server]] |
| `commitserver.signing.key.passphrase.file` | `..._SIGNING_KEY_PASSPHRASE_FILE` | `""` | Passphrase file for that key | [[08 - The Commit Server]] |
| `notificationscontroller.processors.count` | `ARGOCD_NOTIFICATION_CONTROLLER_PROCESSORS_COUNT` | `1` | Notification workers | [[02 - Notifications Internals and Troubleshooting]] |
| `notificationscontroller.selfservice.enabled` | `..._SELF_SERVICE_NOTIFICATION_ENABLED` | `false` | Read notification config from Application namespaces | [[02 - Notifications Internals and Troubleshooting]] |
| `dexserver.disable.tls` | `ARGOCD_DEX_SERVER_DISABLE_TLS` | `false` | Serve Dex without TLS | [[04 - SSO in Argo CD]] |
| `dexserver.connector.failure.continue` | `DEX_CONTINUE_ON_CONNECTOR_FAILURE` (read by Dex) | Dex's own default, not set in Argo CD code | Whether Dex keeps serving when a connector fails | [[04 - SSO in Argo CD]] |

## Sources

- `argo-cd` `util/settings/settings.go` at v3.6.3: key constants, `GetResourcesFilter`, `GetAppInstanceLabelKey`, `GetTrackingMethod`, `GetEnabledSourceTypes`, `GetResourceOverrides`, `appendResourceOverridesFromSplitKeys`, `GetDefaultDiffOptions`, `GetHelmSettings`, `GetKustomizeSettings`, `GetKustomizeBinaryPath`, `updateSettingsFromConfigMap`, `updateSettingsFromSecret`, `RespectRBAC`, `GetMaxWebhookPayloadSize`, `GetWebhookRefreshJitter`, `IsImpersonationEnabled`, `IsImpersonationEnforced`, `GetCommitMessageTemplate`, `InitializeSettings`
- `argo-cd` `util/settings/accounts.go` (`parseAdminAccount`, `parseAccounts`) and `util/settings/resources_filter.go` (`coreExcludedResources`) at v3.6.3
- `argo-cd` `util/rbac/rbac.go` (`ConfigMapPolicyCSVKey`, `PolicyCSV`, `SetMatchMode`, `DefaultScopes`) and `server/rbacpolicy/rbacpolicy.go` at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `cmd/argocd-commit-server/commands/argocd_commit_server.go`, `cmd/argocd-notification/commands/argocd_notification.go`, `cmd/argocd-dex/commands/argocd_dex.go` at v3.6.3 (flag definitions and env defaults)
- `argo-cd` `pkg/apis/application/v1alpha1/cluster_constants.go` and `SetK8SConfigDefaults` in `types.go` at v3.6.3
- `argo-cd` `util/tls/tls.go` (`AddTLSFlagsToCmd`, `AddClientTLSFlagsToCmdWithPrefix`, TLS defaults), `util/cache/cache.go`, `util/cache/redis.go`, `util/http/http.go`, `util/profile/profile.go`, `util/dex/dex.go`, `util/glob/glob.go` at v3.6.3
- `argo-cd` `controller/sync.go` (`delayBetweenSyncWaves`), `controller/cache/cache.go`, `reposerver/apiclient/clientset.go`, `applicationset/generators/interface.go`, `commitserver/commit/commit.go` at v3.6.3
- `argo-cd` `gitops-engine/pkg/cache/manifest_codec.go` at v3.6.3
- `argo-cd` `common/common.go` at v3.6.3 (default addresses, `PasswordPatten`, `LabelKeyAppInstance`)
- `argo-cd` `manifests/install.yaml`, `manifests/ha/install.yaml`, `manifests/install-with-hydrator.yaml`, `manifests/base/repo-server/argocd-repo-server-deployment.yaml` and `Dockerfile` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cm.yaml`, `argocd-cmd-params-cm.yaml`, `argocd-rbac-cm.yaml`, `argocd-secret.yaml`, `feature-maturity.md` and `upgrading/3.3-3.4.md` at v3.6.3

**Next:** [[04 - Annotations and Labels Reference]]
