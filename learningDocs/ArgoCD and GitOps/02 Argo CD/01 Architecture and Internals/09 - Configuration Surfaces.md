#argocd #argocd-core #secrets #troubleshooting

# Configuration surfaces

> [!abstract] What you will learn
> - Every place Argo CD v3.6.3 takes configuration from: custom resources, a fixed set of ConfigMaps and Secrets, labelled credential Secrets, environment variables and flags, mounted files, and annotations.
> - Which component reads which surface, and why the repo server and commit server read none of them directly.
> - How the settings manager (`util/settings`) loads configuration through filtered informers, and the label rule that makes a ConfigMap invisible if you forget it.
> - When a change takes effect: immediately, at next use, after an in-process restart of the API server, or only after a pod restart.
> - How `$key` and `$secret:key` references pull values from Secrets into `argocd-cm`, and their limits.
> - Which objects Argo CD itself writes to, and why that matters when you manage Argo CD with GitOps.
> - How to validate and debug configuration with `argocd admin settings` and the startup logs.

## The problem

Argo CD has no configuration file. Its behaviour is spread across a dozen Kubernetes objects plus environment variables, flags, mounted files and annotations, and each surface has its own reload rules. The classic support questions all come from this: "I changed `argocd-cm` and nothing happened", "my SSO secret reference is not resolved", "the setting works on one component but not another", "Argo CD keeps overwriting the Secret I manage in Git". This chapter is the map of surfaces and the rules for each. It does not list every key: [[03 - Configuration Keys Reference]] does that. It explains where keys live, who reads them, and when they apply.

## The surfaces at a glance

```mermaid
flowchart TB
    subgraph CR["Custom resources"]
        A["Application, AppProject, ApplicationSet"]
    end
    subgraph CM["Named ConfigMaps and Secrets"]
        ACM["argocd-cm"]
        RBAC["argocd-rbac-cm"]
        SEC["argocd-secret"]
        CERT["argocd-tls-certs-cm, argocd-ssh-known-hosts-cm, argocd-gpg-keys-cm"]
        NOTIF["argocd-notifications-cm and -secret"]
    end
    subgraph LBL["Labelled Secrets"]
        REPO["secret-type: repository, repo-creds, repository-write"]
        CLU["secret-type: cluster"]
    end
    subgraph ENV["Process parameters"]
        PARAMS["argocd-cmd-params-cm to env vars to flags"]
    end
    CR --> CTRL["application-controller"]
    CR --> API["argocd-server"]
    ACM --> API
    ACM --> CTRL
    SEC --> API
    RBAC --> API
    REPO --> CTRL
    REPO --> API
    CLU --> CTRL
    CERT -->|"mounted as files"| RS["argocd-repo-server"]
    NOTIF --> N["notifications-controller"]
    PARAMS --> API
    PARAMS --> CTRL
    PARAMS --> RS
    CTRL -->|"settings and credentials inside gRPC requests"| RS
    CTRL -->|"credentials inside gRPC requests"| CS["argocd-commit-server"]
```

| Surface | Objects | Read by | How it is read | When a change applies |
|---|---|---|---|---|
| Custom resources | `Application`, `AppProject`, `ApplicationSet` | Controller, API server, ApplicationSet controller, notifications | Informers | Next event or reconciliation |
| General settings | ConfigMap `argocd-cm` | API server, controller, ApplicationSet controller, Dex wrapper, `argocd admin` | Settings manager informer, read on each use | Mostly at next use; some keys restart the API server in-process; three keys are environment variables (see below) |
| Sensitive settings | Secret `argocd-secret` | Same | Settings manager informer | As `argocd-cm` |
| Other settings Secrets | Any Secret labelled `app.kubernetes.io/part-of: argocd` | Same, through `$name:key` references | Settings manager informer | As `argocd-cm` |
| RBAC | ConfigMap `argocd-rbac-cm` | API server only | Its own informer, selected by name | Immediately (policy reloaded on each update) |
| Process parameters | ConfigMap `argocd-cmd-params-cm` | Every component, via `env` in its manifest | Environment variables read at process start | Only after the pod restarts |
| Repository and cluster credentials | Secrets labelled `argocd.argoproj.io/secret-type` | Controller, API server, ApplicationSet controller | Settings manager informers | Next use |
| Repository TLS, SSH host keys, GnuPG keys | ConfigMaps `argocd-tls-certs-cm`, `argocd-ssh-known-hosts-cm`, `argocd-gpg-keys-cm` | Repo server (and commit server, controller, API server for some) | Mounted as volumes, read as files | After the kubelet refreshes the volume, then at next connection |
| Notifications | `argocd-notifications-cm`, `argocd-notifications-secret` | Notifications controller | Its own informers (`--config-map-name`, `--secret-name`) | See [[01 - Notifications]] |
| Per-object behaviour | Annotations and labels on Applications and on managed resources | Controller, API server | Read with the object | Next reconciliation |
| Internal state | `argocd-app-controller-shard-cm`, `argocd-initial-admin-secret`, `argocd-redis` | Written by Argo CD | n/a | Not configuration; see below |

The names are fixed constants in `common/common.go` (`ArgoCDConfigMapName = "argocd-cm"`, `ArgoCDSecretName`, `ArgoCDRBACConfigMapName`, `ArgoCDCmdParamsConfigMapName`, `ArgoCDKnownHostsConfigMapName`, `ArgoCDTLSCertsConfigMapName`, `ArgoCDGPGKeysConfigMapName` and the notifications names). `docs/operator-manual/declarative-setup.md` states the consequence: "For each specific kind of ConfigMap and Secret resource, there is only a single supported resource name ... if you need to merge things you need to do it before creating them." All of them must live in the Argo CD namespace.

> [!info] The repo server and commit server read no configuration objects
> Neither has a Kubernetes token. The controller and API server read the relevant settings (Kustomize and Helm options, enabled source types, tracking method, repository credentials) and send them inside each gRPC request. That is why a repo-server-side setting such as a Kustomize build option lives in `argocd-cm` but is applied by the repo server: the caller forwards it. See [[04 - The Repo Server]] and [[08 - The Commit Server]].

## The settings manager

Every component that has a Kubernetes token (API server, controller, ApplicationSet controller, the Dex wrapper and the `argocd admin` commands) builds a `SettingsManager` (`util/settings/settings.go`, `NewSettingsManager`). On first use, `ensureSynced` calls `initialize`, which starts three informers in the Argo CD namespace with a 3-minute resync:

| Informer | Filter | Holds |
|---|---|---|
| ConfigMaps | Label selector `app.kubernetes.io/part-of=argocd` (`partOfArgoCDSelector`) | `argocd-cm`, `argocd-cmd-params-cm` and every other labelled ConfigMap |
| Secrets | `argocd.argoproj.io/secret-type!=cluster` | Every Secret in the namespace except cluster Secrets, indexed by project for repository and write credentials |
| Cluster Secrets | `argocd.argoproj.io/secret-type=cluster` (`NewClusterInformer`) | Cluster credentials |

Getters such as `GetSettings`, `GetResourceOverrides` or `GetTrackingMethod` read from these informers' listers every time they are called, so most settings are simply picked up the next time the code asks for them. There is no "reload" step for them.

> [!danger] The label is not optional for ConfigMaps
> The ConfigMap informer only sees ConfigMaps labelled `app.kubernetes.io/part-of: argocd`. `GetConfigMapByName` reads from that lister, so an `argocd-cm` without the label is "not found" to every component, exactly as if it did not exist. `docs/operator-manual/declarative-setup.md` warns: "Be sure to annotate your ConfigMap resources using the label `app.kubernetes.io/part-of: argocd`, otherwise Argo CD will not be able to use them." The shipped manifests carry the label; it is usually lost when someone recreates a ConfigMap by hand or with a tool that replaces metadata.

The rule for Secrets is subtler:

- `argocd-secret` is fetched by name from the Secrets lister (`GetSecretByName`), which is not filtered by the label, so it works with or without it.
- The `$name:key` references described below only see Secrets returned by `getSecrets`, which lists with the `app.kubernetes.io/part-of=argocd` selector. A referenced Secret without the label is silently not found.
- Change notifications (next section) fire only for labelled objects (`isSettingsObject`).

### Change notifications

After the informers sync, `initialize` registers `settingsNotificationEventHandler` on the ConfigMap and Secret informers. For a labelled object that is created after start-up, or updated with a new resource version, it calls `GetSettings` and pushes the new `ArgoCDSettings` to every subscriber (`notifySubscribers`, which logs `Notifying N settings subscribers`). A parse failure logs `Unable to parse updated settings: <err>` and notifies nobody.

Subscribers decide what a change means:

- **API server** (`server/server.go`, `watchSettings`). It compares the new settings with the old and, if the Dex configuration, the Dex connector ID, the OIDC configuration, `url`, `additionalUrls` or any webhook secret (GitHub, Docker Hub, GitLab, Bitbucket, Bitbucket Server, Gogs, Harbor) changed, logs for example `oidc config modified. restarting` and sends itself a `GracefulRestartSignal`. That shuts down the listeners and the run loop in `cmd/argocd-server/commands/argocd_server.go` starts a fresh server in the same process; the pod does not restart. Extension configuration (`extension.config`) is applied without a restart (`extensions configs modified. Updating proxy registry...`), and a changed TLS certificate is picked up through `tls.Config.GetCertificate` (`tls certificate modified. reloading certificate`).
- **Controller** (`controller/cache/cache.go`, `watchSettings`). It recomputes its `cacheSettings` (resource inclusions and exclusions, resource overrides used for ignoring updates, instance label key, tracking method, installation ID, manifest compression settings) and, if any differ, invalidates its cluster caches, which forces a re-list of every cluster. See [[06 - The Cluster Cache]].
- **Dex wrapper** (`cmd/argocd-dex/commands/argocd_dex.go`): regenerates the Dex configuration and restarts Dex when it changes.

Separately, changes to `argocd-cm`, repository Secrets and cluster Secrets invalidate the controller's project cache through `onRepoOrClusterChanged` (`argoCDConfigMapEventHandler`, `repositorySecretEventHandler`, `clusterSecretEventHandler`), because `globalProjects` and repository bindings affect project evaluation.

## The RBAC ConfigMap

`argocd-rbac-cm` is not read through the settings manager. The API server's enforcer (`util/rbac/rbac.go`, `newInformer`) watches it with a field selector `metadata.name=argocd-rbac-cm` and reloads the policy on every update whose resource version changed. Keys: `policy.csv`, any additional `policy.<name>.csv` keys (merged), `policy.default`, `policy.matchMode` and `scopes`. Because it is selected by name, it works without the part-of label, but keep the label for consistency. Only the API server enforces Argo CD RBAC; the controller and the other components never read this ConfigMap. The policy language is in [[02 - The RBAC Model and Policy Language]].

## Process parameters: `argocd-cmd-params-cm`

Every component's flags read their defaults from environment variables (for example `--repo-server` defaults to `ARGOCD_SERVER_REPO_SERVER`), and the shipped manifests fill those variables from `argocd-cmd-params-cm` with `configMapKeyRef ... optional: true`. The chain, and its precedence, is:

```text
explicit command-line flag  >  environment variable (from argocd-cmd-params-cm or set directly)  >  code default
```

- **A pod restart is required.** Kubernetes resolves `configMapKeyRef` only when the container starts. Editing `argocd-cmd-params-cm` does nothing until the affected Deployment or StatefulSet is restarted (`kubectl -n argocd rollout restart ...`). This is the most common "my change did nothing" cause.
- **Missing keys fall back to code defaults.** `optional: true` means a missing key, or a missing ConfigMap, leaves the variable unset and the flag keeps its built-in default.
- **One exception is live.** The `<component>.profile.enabled` keys are mounted as a file (`/home/argocd/params/profiler.enabled`), not as an environment variable, so the pprof endpoints can be switched on without a restart once the kubelet refreshes the volume.
- **Some knobs have no ConfigMap key at all.** Variables such as `ARGOCD_APPLICATION_TREE_SHARD_SIZE`, `ARGOCD_PAUSE_GEN_AFTER_FAILED_ATTEMPTS` or `ARGOCD_GRPC_MAX_SIZE_MB` must be set directly on the container. Flags such as the Redis TLS flags must be added as container arguments.

The full list of keys with their defaults is `docs/operator-manual/argocd-cmd-params-cm.yaml` at the tag, summarised in [[03 - Configuration Keys Reference]].

> [!warning] Three `argocd-cm` keys behave like process parameters
> The controller and repo server manifests also read `timeout.reconciliation`, `timeout.hard.reconciliation` and `timeout.reconciliation.jitter` from **`argocd-cm`** through `configMapKeyRef` (into `ARGOCD_RECONCILIATION_TIMEOUT`, `ARGOCD_HARD_RECONCILIATION_TIMEOUT` and `ARGOCD_RECONCILIATION_JITTER`; the repo server reads only the first). Although they sit in `argocd-cm`, they need a restart of the controller (and of the repo server for `timeout.reconciliation`) to take effect. `docs/operator-manual/high_availability.md` says the same: "Restart the argocd-application-controller to apply this change."

## Secret references in settings

`updateSettingsFromSecret` builds one map of secret values for the settings manager:

- every key of `argocd-secret`, under its plain key name (`oidc.auth0.clientSecret`);
- every key of every Secret labelled `app.kubernetes.io/part-of: argocd`, under `<secret name>:<key>` (`sso-secret:clientSecret`).

`ReplaceStringSecret` then resolves a string that starts with `$`: it strips the `$`, looks the rest up in that map, and returns the value with surrounding whitespace trimmed. If the key is not found it logs `secret key does not exist in secret` and returns the original string unchanged, so the literal `$sso-secret:clientSecret` ends up being used as the value.

Where references are resolved at v3.6.3 (`ReplaceStringSecret` and `ReplaceMapSecrets` call sites):

| Setting | Resolved by |
|---|---|
| `oidc.config` (every string inside it) | `ArgoCDSettings.oidcConfig` |
| `dex.config` (every string inside it) | `util/dex/config.go` |
| `webhook.*` secrets in `argocd-secret` | `GetWebhook*Secret` getters |
| `extension.config` | `server/extension/extension.go` |
| ApplicationSet plugin generator tokens | `applicationset/generators/plugin.go` |

Other `argocd-cm` keys are used literally. Repository and cluster Secrets do not use this mechanism; they are Secrets themselves. The notifications controller has its own `$key` convention against `argocd-notifications-secret`.

## Mounted configuration files

Three ConfigMaps are consumed as files, not through the API:

| ConfigMap | Mount path (default) | Used for | How it is read |
|---|---|---|---|
| `argocd-tls-certs-cm` | `/app/config/tls` (`common.DefaultPathTLSConfig`, `ARGOCD_TLS_DATA_PATH`) | Custom CA certificates per Git or Helm server host name | `util/cert/cert.go`, `GetCertificateForConnect`, on each connection |
| `argocd-ssh-known-hosts-cm` | `/app/config/ssh` (`common.DefaultPathSSHConfig`, `ARGOCD_SSH_DATA_PATH`) | SSH host keys | The image symlinks `/etc/ssh/ssh_known_hosts` to `/app/config/ssh/ssh_known_hosts` (`Dockerfile`), so every `ssh` invocation reads it |
| `argocd-gpg-keys-cm` | `/app/config/gpg/source` in the repo server | Public keys for signature verification | `reposerver/gpgwatcher.go`, `StartGPGWatcher`, watches the directory with fsnotify and resyncs the keyring |

Files in a ConfigMap volume are updated by the kubelet some time after the ConfigMap changes (its sync period plus cache delay), not instantly. The API server writes these three ConfigMaps when you use `argocd cert add-tls`, `argocd cert add-ssh` or `argocd gpg add` (`util/db/certificate.go`, `util/db/gpgkeys.go`, `SaveTLSCertificateData`, `SaveSSHKnownHostsData`, `SaveGPGPublicKeyData`).

## Objects Argo CD writes itself

Configuration is not one-way. Several objects are created or updated by Argo CD, which matters as soon as you manage the Argo CD namespace with GitOps ([[01 - Declarative Setup and Self-Management]]):

| Object | Written by | What | Source |
|---|---|---|---|
| `argocd-secret` | API server at start-up (`InitializeSettings`) | `server.secretkey` (JWT signing key) if missing, a self-signed `tls.crt`/`tls.key` if no certificate exists and the server is not insecure, `admin.password` and `admin.passwordMtime` on first start | `util/settings/settings.go`, `InitializeSettings`, `saveSignatureAndCertificate` |
| `argocd-secret` and `argocd-cm` | API server on account changes | Password hashes, token lists (`accounts.<name>.tokens`, `admin.tokens`), `accounts.<name>.enabled` and capabilities | `util/settings/accounts.go`, `saveAccount` |
| `argocd-initial-admin-secret` | API server on first start | The generated admin password, key `password` | `InitializeSettings` |
| Certificate and GnuPG ConfigMaps | API server on `argocd cert` and `argocd gpg` commands | Host certificates, known hosts, public keys | `util/db/certificate.go`, `util/db/gpgkeys.go` |
| Repository and cluster Secrets | API server on `argocd repo add`, `argocd cluster add` and UI equivalents | Credentials | `util/db` |
| `argocd-redis` | Redis init container | The Redis password | [[07 - Redis and the Caching Layers]] |
| `argocd-app-controller-shard-cm` | Controller | Shard heartbeat and assignment | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |

> [!warning] Managing `argocd-secret` from Git
> If an Application manages `argocd-secret`, only the keys declared in Git are enforced. Keys the API server writes that Git never declared (`server.secretkey`, a generated certificate) are owned by the API server's field manager under server-side apply and are never in the last-applied annotation under client-side apply, so they are neither diffed nor removed. The fight starts when Git declares a key the API server also writes, such as `admin.password`, `admin.passwordMtime` or an account's token list: every password change or token creation is reverted by self-heal. A `Replace=true` sync replaces the whole object and does drop undeclared keys. Either keep such keys out of Git, or leave `argocd-secret` out of Git and put your own sensitive values into a separate labelled Secret referenced with `$name:key`. Losing `server.secretkey` invalidates every session and API token.

The API server's TLS certificate is a special case: if a Secret named `argocd-server-tls` exists, its certificate is used and marked external (`CertificateIsExternal`), and `saveSignatureAndCertificate` then deletes `tls.crt` and `tls.key` from `argocd-secret` rather than writing them.

## Annotations and labels as configuration

Per-object behaviour lives on the objects themselves:

| Where | Examples | Covered in |
|---|---|---|
| On Applications | `argocd.argoproj.io/refresh`, `argocd.argoproj.io/manifest-generate-paths`, `argocd.argoproj.io/skip-reconcile` (Alpha), `argocd.argoproj.io/compare-options` | [[01 - Refresh, Hard Refresh and Sync]], [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| On managed resources | `argocd.argoproj.io/sync-options`, `argocd.argoproj.io/sync-wave`, `argocd.argoproj.io/hook`, `argocd.argoproj.io/compare-options` | [[05 - Sync Options]], [[06 - Sync Phases, Waves and Hooks]] |
| On Secrets | `argocd.argoproj.io/secret-type: repository`, `repo-creds`, `repository-write`, `cluster` | [[08 - Private Repositories and Credential Templates]], [[01 - Cluster Management and Credentials]] |

A complete list is in [[04 - Annotations and Labels Reference]].

## Example

An illustrative set of settings objects for `argocd.example.com` with OIDC SSO whose client secret lives in a separate Secret, a read-only default role, and two process parameters. Comments say when each change takes effect.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: sso-secret
  namespace: argocd
  labels:
    # Required: without it the $sso-secret:clientSecret reference below is not resolved.
    app.kubernetes.io/part-of: argocd
type: Opaque
stringData:
  clientSecret: "<from your identity provider>"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    # Required: without it every component treats argocd-cm as missing.
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  # Changing url or oidc.config makes the API server restart itself in-process.
  url: https://argocd.example.com
  oidc.config: |
    name: Example SSO
    issuer: https://sso.example.com
    clientID: argocd
    clientSecret: $sso-secret:clientSecret
    requestedScopes: ["openid", "profile", "email", "groups"]
  # Read at next use by the controller and forwarded to the repo server; changing it invalidates
  # the controller's cluster caches only if it changes the cache settings (this key does not).
  kustomize.buildOptions: --enable-helm
  # Lives in argocd-cm but is an environment variable: restart the controller and repo server.
  timeout.reconciliation: 300s
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-rbac-cm
    app.kubernetes.io/part-of: argocd
data:
  # Reloaded by the API server as soon as the ConfigMap is updated.
  policy.default: role:readonly
  policy.csv: |
    g, platform-admins, role:admin
  scopes: "[groups]"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cmd-params-cm
    app.kubernetes.io/part-of: argocd
data:
  # Environment variables: restart the API server and the controller after changing.
  server.insecure: "true"
  controller.status.processors: "50"
```

> [!info] Built from
> `docs/operator-manual/argocd-cm.yaml`, `argocd-rbac-cm.yaml`, `argocd-cmd-params-cm.yaml`, `user-management/index.md` ("Sensitive Data and SSO Client Secrets") and `declarative-setup.md` at v3.6.3, and the reload behaviour in `util/settings/settings.go`, `server/server.go` (`watchSettings`), `util/rbac/rbac.go` and the base manifests. `server.insecure: "true"` assumes TLS is terminated in front of the API server; see [[10 - Installation Flavours]] and the ingress documentation.

## Under the hood

What happens between `kubectl apply -f argocd-cm.yaml` and a running component using the new value:

1. **Informer event.** The settings manager's ConfigMap informer (label-filtered) receives the update. `argoCDConfigMapEventHandler` calls `onRepoOrClusterChanged` (the controller uses it to invalidate its project cache).
2. **Notification.** `settingsNotificationEventHandler.UpdateFunc` sees a new resource version on a labelled object and calls `tryNotify` → `GetSettings`, which reads `argocd-cm`, `argocd-secret` and all labelled Secrets from the listers, builds the secret-value map (`updateSettingsFromSecret`, including the external `argocd-server-tls` certificate via `loadTLSCertificate`) and then the settings struct (`updateSettingsFromConfigMap`).
3. **Fan-out.** `notifySubscribers` sends the struct to every subscriber channel in a goroutine.
4. **API server.** `watchSettings` diffs selected fields; on a restart-worthy change it unsubscribes and sends `GracefulRestartSignal`; `Run` shuts down; the loop in `NewCommand` calls `Listen` and `Run` again, which re-reads settings and rebuilds the SSO client, webhook handler and Dex proxy.
5. **Controller.** `liveStateCache.watchSettings` reloads `cacheSettings` (`loadCacheSettings`) and invalidates cluster caches on a difference. Other settings (resource customizations for health and diff, Kustomize and Helm options, enabled source types) are read on demand during each reconciliation.
6. **Everything else** reads through getters at next use: for example `GetResourceOverrides` merges `resource.customizations` and the split `resource.customizations.<type>.<group_kind>` keys each time it is called (`appendResourceOverridesFromSplitKeys`).

`InitializeSettings`, run by the API server at start-up, is the only place settings are created: it generates the admin password (16 characters from `crypto/rand`, stored bcrypt-hashed, with the clear text in `argocd-initial-admin-secret`), the 32-byte `server.secretkey`, and a self-signed certificate for `localhost`, `argocd-server`, `argocd-server.<ns>`, `argocd-server.<ns>.svc` and `argocd-server.<ns>.svc.cluster.local`. A conflict on save (another replica got there first) is logged as `conflict when initializing settings. assuming updated by another replica`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Every setting in `argocd-cm` is ignored, errors mention `configmap "argocd-cm" not found` although it exists | Missing `app.kubernetes.io/part-of: argocd` label | Add the label |
| SSO fails with an invalid client secret; the configured value looks like `$sso-secret:clientSecret` | Referenced Secret lacks the part-of label, wrong name or key; log shows `secret key does not exist in secret` | Label the Secret, fix the reference |
| A change in `argocd-cmd-params-cm` has no effect | Environment variables are read at container start | Restart the affected workloads |
| `timeout.reconciliation` change in `argocd-cm` has no effect | It is mapped to an environment variable | Restart the controller and repo server |
| An edit to `argocd-rbac-cm` seems to have no effect | The new `policy.csv` did not load (the API server logs the loader error), or the rule does not match the subject you think (group name, project-scoped object syntax) | Validate with `argocd admin settings rbac validate` and test with `argocd admin settings rbac can` before applying |
| Users are logged out, or new passwords and tokens vanish, after GitOps syncs of the Argo CD namespace | `argocd-secret` in Git declares keys the API server also writes, or is synced with `Replace=true`, which drops the undeclared `server.secretkey` | Keep API-written keys out of Git, never use `Replace=true` on it, or keep `argocd-secret` out of Git |
| API server briefly drops connections after editing `argocd-cm` | URL, OIDC, Dex or webhook secret changed, triggering an in-process restart | Expected; batch such changes |
| Every cluster is re-listed after an `argocd-cm` edit | A cache-relevant setting changed (exclusions, inclusions, tracking, installation ID, ignore-update overrides, manifest compression) | Expected; plan such edits outside busy hours on large fleets |
| A new CA certificate is not trusted for a minute or more | The kubelet has not refreshed the mounted `argocd-tls-certs-cm` volume yet | Wait for the volume sync, or restart the repo server |
| Two settings objects exist, e.g. `argocd-cm` and `argocd-cm-extra`, and the extra one is ignored | Only the fixed names are read | Merge into the single named object before applying |

## Debugging

- **Validate before applying.** `argocd admin settings validate --argocd-cm-path ./argocd-cm.yaml --argocd-secret-path ./argocd-secret.yaml` validates the `accounts`, `general`, `kustomize` and `resource-overrides` groups offline; with `--load-cluster-settings` it reads the live objects. `argocd admin settings rbac validate` and `argocd admin settings rbac can` test RBAC policy. `argocd admin settings resource-overrides health|ignore-differences|ignore-resource-updates|list-actions|run-action` exercise `resource.customizations` against a local manifest.
- **Check labels.** `kubectl -n argocd get cm,secret -l app.kubernetes.io/part-of=argocd` lists exactly what the settings manager can see as labelled.
- **Check the effective process parameters.** `kubectl -n argocd get pod <pod> -o jsonpath='{.spec.containers[0].env}'` shows the variables and their sources; remember the pod only has the values it started with.
- **Watch the logs.** Settings manager start: `Starting configmap/secret informers`, `Configmap/secret informer synced`. Changes: `Notifying N settings subscribers`, `Unable to parse updated settings: ...`. API server restarts: `<thing> modified. restarting` followed by `API Server received signal: ...`. Initialisation: `Initialized admin password`, `Initialized server signature`, `Initialized TLS certificate`.
- **Effective settings over the API.** `argocd account can-i` and the UI's settings pages reflect what the API server loaded; `GET /api/v1/settings` returns the public part of the settings.

## When to use which surface

| You want to change | Use | Not |
|---|---|---|
| A behaviour that is per application or per resource | Application spec, annotations on the Application or resource | A global `argocd-cm` key that affects everyone |
| A global feature or integration (SSO, URL, resource customizations, tracking method) | `argocd-cm` | `argocd-cmd-params-cm` |
| A secret value used by `argocd-cm` (SSO client secret, webhook secret) | A labelled Secret referenced with `$name:key`, or `argocd-secret` | Plain text in `argocd-cm` |
| Who may do what | `argocd-rbac-cm` and AppProject roles | Kubernetes RBAC alone (it does not govern the Argo CD API) |
| How a process runs (concurrency, timeouts, addresses, TLS between components) | `argocd-cmd-params-cm`, then restart | `argocd-cm` |
| A knob with no ConfigMap key | An environment variable or argument in a Kustomize patch of the workload | Editing the live Deployment by hand |
| Repository CAs, SSH host keys, GnuPG keys | The three certificate ConfigMaps, declaratively | The CLI, if the namespace is managed by GitOps (it would drift) |

## Sources

- `argo-cd` `util/settings/settings.go`: `SettingsManager`, `initialize`, `ensureSynced`, `GetConfigMapByName`, `GetSecretByName`, `getSecrets`, `GetSettings`, `updateSettingsFromSecret`, `settingsNotificationEventHandler`, `notifySubscribers`, `InitializeSettings`, `saveSignatureAndCertificate`, `ReplaceStringSecret`, `ReplaceMapSecrets`, key constants, at v3.6.3
- `argo-cd` `util/settings/accounts.go`, `saveAccount`, at v3.6.3
- `argo-cd` `util/rbac/rbac.go`, `newInformer`, `RunPolicyLoader`, policy key constants, at v3.6.3
- `argo-cd` `server/server.go`, `watchSettings`, `Run`, `TerminateRequested`; `cmd/argocd-server/commands/argocd_server.go`, `NewCommand` run loop, at v3.6.3
- `argo-cd` `controller/cache/cache.go`, `cacheSettings`, `loadCacheSettings`, `watchSettings`, at v3.6.3
- `argo-cd` `common/common.go` (ConfigMap and Secret names, default paths, environment variable names), at v3.6.3
- `argo-cd` `util/cert/cert.go`, `GetCertificateForConnect`; `reposerver/gpgwatcher.go`, `StartGPGWatcher`; `Dockerfile` (known hosts symlink); `util/db/certificate.go`, `util/db/gpgkeys.go`; `util/dex/config.go`; `server/extension/extension.go`; `applicationset/generators/plugin.go`, at v3.6.3
- `argo-cd` `manifests/base/*` (environment mappings, `/home/argocd/params` mounts, labels), at v3.6.3
- `argo-cd` `docs/operator-manual/declarative-setup.md`, `argocd-cm.yaml`, `argocd-rbac-cm.yaml`, `argocd-cmd-params-cm.yaml`, `user-management/index.md`, at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_admin_settings_validate.md` and sibling `argocd_admin_settings_*` pages, at v3.6.3

## Key takeaways

- Argo CD is configured through fixed-name objects in its namespace, labelled credential Secrets, environment variables from `argocd-cmd-params-cm`, mounted files, and annotations. There is no configuration file.
- ConfigMaps are only visible with the `app.kubernetes.io/part-of: argocd` label. `argocd-secret` works without it, but Secrets referenced with `$name:key` need it.
- Most `argocd-cm` and `argocd-secret` values are read at next use. URL, SSO and webhook-secret changes restart the API server in-process. Cache-relevant changes make the controller re-list clusters.
- `argocd-rbac-cm` is reloaded immediately and is read only by the API server.
- `argocd-cmd-params-cm`, and three timeout keys in `argocd-cm`, become environment variables and need a pod restart.
- The repo server and commit server read no configuration objects; their callers forward settings and credentials.
- Argo CD writes to `argocd-secret`, `argocd-cm`, the certificate ConfigMaps and credential Secrets. Plan for that before managing them with GitOps.

## Common misconceptions

- **"Editing `argocd-cmd-params-cm` reconfigures Argo CD live."** Only after a restart.
- **"Everything in `argocd-cm` is live."** Three timeout keys are environment variables.
- **"Any Secret can be referenced with `$name:key`."** Only Secrets labelled `app.kubernetes.io/part-of: argocd`.
- **"An unresolved secret reference fails loudly."** It logs a warning and uses the literal string.
- **"The repo server reads `argocd-cm`."** It has no Kubernetes token; the controller and API server forward the settings it needs.
- **"Changing SSO configuration requires restarting the API server pod."** The API server restarts itself in-process when it sees the change.
- **"I can split settings across several ConfigMaps."** Only the fixed names are read.

## Self-check questions

1. A colleague recreated `argocd-cm` with `kubectl create configmap argocd-cm --from-file=...` and now every setting is ignored. Why, exactly, and what is the fix?
2. Which of these require a restart: changing `url` in `argocd-cm`, changing `policy.csv`, changing `controller.status.processors`, changing `timeout.reconciliation`, adding a CA to `argocd-tls-certs-cm`? Say what kind of restart, if any.
3. Write the reference that pulls key `token` from Secret `gitlab-webhook` into `webhook.gitlab.secret`, and list what must be true for it to resolve.
4. Why can the repo server apply a Kustomize build option even though it never reads `argocd-cm`?
5. Your Argo CD namespace is managed by an Application with self-heal. Which objects will Argo CD and the Application fight over, and how do you avoid it?
6. After an edit to `resource.exclusions`, the controller's memory and API traffic spike for several minutes. Explain.

> [!success]- Answers
> 1. `kubectl create configmap` creates the object without the `app.kubernetes.io/part-of: argocd` label. The settings manager's ConfigMap informer filters on that label, so `GetConfigMapByName("argocd-cm")` returns not found to every component. Add the label (and keep it in whatever tool manages the object).
> 2. `url`: no pod restart, but the API server restarts itself in-process. `policy.csv`: none, reloaded immediately by the API server's RBAC informer. `controller.status.processors`: a controller pod restart (it is an environment variable from `argocd-cmd-params-cm`). `timeout.reconciliation`: a controller and repo server restart (also an environment variable, despite living in `argocd-cm`). CA in `argocd-tls-certs-cm`: no restart; it is read from the mounted file on the next connection once the kubelet has refreshed the volume.
> 3. In `argocd-secret`, set `webhook.gitlab.secret: $gitlab-webhook:token`. The Secret `gitlab-webhook` must be in the Argo CD namespace, carry the `app.kubernetes.io/part-of: argocd` label, and contain key `token`. Webhook secrets are resolved by `GetWebhookGitLabSecret` through `ReplaceStringSecret`.
> 4. The controller (or API server) reads `kustomize.buildOptions` through the settings manager and sends it to the repo server inside the manifest-generation request (`KustomizeOptions`). The repo server applies what it receives.
> 5. `argocd-secret` (`server.secretkey`, `admin.password`, `admin.passwordMtime`, token lists, possibly `tls.crt`/`tls.key`), `argocd-cm` (account enabled flags and capabilities written by account changes), the certificate and GnuPG ConfigMaps if anyone uses the CLI, and repository or cluster Secrets created through the API. Avoid it by managing stable values for those keys, keeping such objects out of the Application, or using `ignoreDifferences` for the keys Argo CD writes, and by making Git the only way to change certificates and credentials.
> 6. `resource.exclusions` is part of the controller's `cacheSettings`. `watchSettings` detects the difference and invalidates the cluster caches, so the controller re-lists and re-watches every resource kind on every managed cluster.

## Exercises

1. Read `settingsNotificationEventHandler` and `initialize` in `util/settings/settings.go` and explain why an informer's 3-minute resync does not cause a settings notification every 3 minutes.
2. Write a Kustomize overlay for the Argo CD namespace that manages `argocd-cm`, `argocd-rbac-cm` and `argocd-cmd-params-cm` from Git and adds a `checksum` annotation to the workloads so that a change to `argocd-cmd-params-cm` triggers a rollout automatically. Explain why this is needed.
3. Make a table of every key in `server/server.go`'s `watchSettings` that causes an in-process restart and, for each, a scenario where that restart is visible to users.
4. Design a secrets layout for SSO, webhooks and extensions in which no secret value is stored in `argocd-secret`. List every Secret, its labels and the references in `argocd-cm`.

## What changed in your mental model?

Before: Argo CD is configured through `argocd-cm`, and changes apply when you save it. After: there are several distinct surfaces with different readers and reload rules. Labelled ConfigMaps are read live through informers, with some changes restarting the API server in-process and others invalidating the controller's caches; `argocd-rbac-cm` reloads instantly; `argocd-cmd-params-cm` and three `argocd-cm` timeouts need pod restarts; certificate ConfigMaps are files; and the repo server and commit server never read any of it directly. Argo CD also writes to several of these objects itself.

## Can you explain this to a teammate?

A teammate edited `controller.status.processors` and `resource.exclusions` in the same change, saw the controller's memory spike but no change in throughput, and concluded that the processor setting is broken. In two minutes, explain both observations and what they should do next.

## Red-team this design

> The platform team keeps all Argo CD settings in one Helm-rendered ConfigMap called `argocd-config` and copies it into `argocd-cm` with a nightly job that runs `kubectl create configmap argocd-cm --dry-run=client -o yaml | kubectl replace -f -`. SSO client secrets and webhook secrets are referenced as `$platform-secrets:...`, where `platform-secrets` is created by an external secrets operator without custom labels. `argocd-secret` is in Git with only `admin.password` set, and the Argo CD namespace is managed by an Application with self-heal. Process parameters are tuned in `argocd-cmd-params-cm` whenever there is an incident.

What can go wrong?

> [!success]- Discussion
> - **`kubectl create configmap ... | kubectl replace`** drops the `app.kubernetes.io/part-of: argocd` label every night, making `argocd-cm` invisible to all components until someone notices. Every night Argo CD loses SSO, resource customizations and more.
> - **`platform-secrets` without the label:** `$platform-secrets:...` references never resolve, the literal strings are used, SSO and webhooks fail with only a warning in the log.
> - **`argocd-secret` in Git with only `admin.password`:** `server.secretkey` survives (undeclared keys are not enforced), but every password change made through the API is reverted by self-heal, and the bcrypt hash plus its `passwordMtime` now live in Git; if anyone later adds `Replace=true` to the sync options, the whole Secret is replaced, `server.secretkey` disappears and every session and token is invalidated.
> - **Incident-time edits to `argocd-cmd-params-cm`:** nothing happens until restart, so tuning during an incident appears useless, and later restarts apply forgotten changes unexpectedly. They also drift from Git if the namespace is self-healed.
> - **Better:** manage `argocd-cm` directly with its labels, label every referenced Secret (configure the external secrets operator's template to add the label), keep `argocd-secret` out of Git or manage all its Argo-written keys, and treat `argocd-cmd-params-cm` changes as deployments with an automatic rollout on change.

## Common interview and system-design question

*"How does Argo CD pick up configuration changes, and how would you manage its configuration safely with GitOps?"* A strong answer names the surfaces (CRDs, fixed-name ConfigMaps and Secrets, labelled credential Secrets, process parameters, mounted files, annotations), explains the informer-based settings manager and the part-of label requirement, distinguishes reload behaviours (at next use, in-process API server restart, controller cache invalidation, immediate RBAC reload, pod restart for environment variables), and covers secret references with `$name:key`. On GitOps it raises the objects Argo CD writes itself (`argocd-secret`, account keys in `argocd-cm`, certificate ConfigMaps, credential Secrets), the need for an automatic rollout on `argocd-cmd-params-cm` changes, validation with `argocd admin settings validate` in CI, and keeping secret values out of Git.

## What to build next

Do exercise 2 and add `argocd admin settings validate` and `argocd admin settings rbac validate` to the CI pipeline of the repository that holds your Argo CD configuration. Then read [[10 - Installation Flavours]], which shows how the same configuration surfaces change between the cluster-wide, namespaced, core and HA installs.

**Next:** [[10 - Installation Flavours]]
