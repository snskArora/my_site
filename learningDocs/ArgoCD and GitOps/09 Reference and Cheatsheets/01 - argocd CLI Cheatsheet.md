#argocd #reference #sync #troubleshooting

# argocd CLI cheatsheet

> [!abstract] What you will learn
> - Every `argocd` command at v3.6.3, grouped by the task you want to do, with a one-line meaning and the chapter that explains it.
> - The global flags and environment variables that decide which server, token and transport the CLI uses, with their code defaults.
> - The flags that matter for each task, with defaults taken from the cobra definitions in `cmd/argocd/commands` and `cmd/util` (cobra is the Go library that defines the CLI's commands and flags).
> - The shared Application flags (`argocd app create`, `app set`, `app add-source`) grouped by source type: Git path, Helm, Kustomize, directory and Jsonnet, plugin, hydrator, destination, sync policy and retry.
> - The `argocd admin` commands, which talk to Kubernetes directly instead of the API server.
> - The defaults that cause the most trouble in scripts: `--timeout 0`, `--cascade true`, tokens that never expire, and `--dry-run true` on some admin commands.

This page is for lookup. Every default below is the value in the flag definition at v3.6.3, not the value from the online docs. The semantics behind a flag live in the linked chapter; [[08 - CI Integration and the argocd CLI]] explains how the CLI connects, what each waiting command waits for, and the exit codes.

Conventions in the tables:

- `""` means an empty string, `[]` an empty list. "Repeatable" means the flag may be given more than once.
- `-N` is `--app-namespace` (or `--appset-namespace` for `appset` commands): the namespace of the Application itself, needed only for Applications outside the Argo CD namespace ([[05 - Applications in Any Namespace]]). Most `app` commands also accept the qualified name `<namespace>/<name>`.
- A timeout of `0` means "wait forever".

## Global flags

These are persistent flags on the root command (`NewCommand` in `cmd/argocd/commands/root.go`), so every subcommand accepts them. Most read their default from `ARGOCD_OPTS` first (`config.GetFlag`, `util/config/env.go`), then from the environment variable named in the table.

| Flag | Default | Meaning | Chapter |
|---|---|---|---|
| `--server` | `$ARGOCD_SERVER`, else the current context | Argo CD API server address | [[08 - CI Integration and the argocd CLI]] |
| `--auth-token` | `$ARGOCD_AUTH_TOKEN`, else the current context | Bearer token to send | [[03 - Local Users, Accounts and API Tokens]] |
| `--config` | `localconfig.DefaultLocalConfigPath()` (see below) | Path to the local config file written by `argocd login` | [[08 - CI Integration and the argocd CLI]] |
| `--argocd-context` | `""` | Use this context from the config file instead of the current one | [[08 - CI Integration and the argocd CLI]] |
| `--grpc-web` | `false` | Use gRPC-web, "Useful if Argo CD server is behind proxy which does not support HTTP2" | [[03 - The API Server]] |
| `--grpc-web-root-path` | `""` | gRPC-web under a URL path prefix | [[03 - The API Server]] |
| `--plaintext` | `false` | No TLS at all | [[08 - CI Integration and the argocd CLI]] |
| `--insecure` | `false` | Skip server certificate and domain verification | [[08 - CI Integration and the argocd CLI]] |
| `--server-crt` | `""` | Trust this server certificate file | [[08 - CI Integration and the argocd CLI]] |
| `--client-crt`, `--client-crt-key` | `""` | Client certificate and key for mutual TLS to the API server | [[03 - The API Server]] |
| `--header`, `-H` | `[]` | Extra request header, repeatable or comma-separated | [[08 - CI Integration and the argocd CLI]] |
| `--http-retry-max` | `0` | Retries for establishing the HTTP connection | [[08 - CI Integration and the argocd CLI]] |
| `--port-forward` | `false` | Port-forward to an `argocd-server` pod through the kubeconfig | [[08 - CI Integration and the argocd CLI]] |
| `--port-forward-namespace` | `""` | Namespace for `--port-forward` | [[08 - CI Integration and the argocd CLI]] |
| `--core` | `false` | "CLI talks directly to Kubernetes instead of talking to Argo CD API server"; runs the API logic in-process with your kubeconfig and bypasses Argo CD authentication and RBAC | [[10 - Installation Flavours]] |
| `--kube-context` | `""` | "Directs the command to the given kube-context" (used when the CLI talks to Kubernetes: `--core`, `--port-forward`) | [[10 - Installation Flavours]] |
| `--server-name` | `$ARGOCD_SERVER_NAME`, else `argocd-server` | Component name label of the API server, for port-forward and core mode on non-default installs | [[10 - Installation Flavours]] |
| `--repo-server-name` | `$ARGOCD_REPO_SERVER_NAME`, else `argocd-repo-server` | Same, for the repo server | [[10 - Installation Flavours]] |
| `--controller-name` | `$ARGOCD_APPLICATION_CONTROLLER_NAME`, else `argocd-application-controller` | Same, for the application controller | [[10 - Installation Flavours]] |
| `--redis-name` | `$ARGOCD_REDIS_NAME`, else `argocd-redis` | Same, for Redis | [[07 - Redis and the Caching Layers]] |
| `--redis-haproxy-name` | `$ARGOCD_REDIS_HAPROXY_NAME`, else `argocd-redis-ha-haproxy` | Same, for the Redis HA proxy | [[07 - Redis and the Caching Layers]] |
| `--redis-compress` | `$REDIS_COMPRESSION`, else `gzip` | Must match the controller's Redis compression in core mode (`gzip` or `none`) | [[07 - Redis and the Caching Layers]] |
| `--prompts-enabled` | from the local config, `false` when unset | Force optional interactive prompts on or off | [[03 - Local Users, Accounts and API Tokens]] |
| `--logformat` | `json` | CLI log format, `json` or `text` | [[04 - Logs, Tracing and Observability]] |
| `--loglevel` | `info` | CLI log level, `debug`, `info`, `warn` or `error` | [[04 - Logs, Tracing and Observability]] |

Every `argocd admin` command that reads the cluster accepts the kubectl flags `--kubeconfig`, `--namespace`/`-n`, `--context` and friends (`cli.AddKubectlFlagsToCmd`, `util/cli/cli.go`).

## Environment and local config

| Name | Effect | Source | Chapter |
|---|---|---|---|
| `ARGOCD_SERVER` | Default for `--server` | `common.EnvServer`, `common/common.go` | [[08 - CI Integration and the argocd CLI]] |
| `ARGOCD_AUTH_TOKEN` | Default for `--auth-token` | `common.EnvAuthToken` | [[08 - CI Integration and the argocd CLI]] |
| `ARGOCD_OPTS` | Shell-split list of `--flag value` pairs that become the defaults of the global flags; beats the variables above, loses to explicit flags | `LoadFlags`, `util/config/env.go` | [[08 - CI Integration and the argocd CLI]] |
| `ARGOCD_CONFIG_DIR` | Directory of the local config file; otherwise `~/.argocd` if it exists, else `$XDG_CONFIG_HOME/argocd` or `~/.config/argocd` | `DefaultConfigDir`, `util/localconfig/localconfig.go` | [[08 - CI Integration and the argocd CLI]] |
| `ARGOCD_SERVER_NAME`, `ARGOCD_REPO_SERVER_NAME`, `ARGOCD_APPLICATION_CONTROLLER_NAME`, `ARGOCD_REDIS_NAME`, `ARGOCD_REDIS_HAPROXY_NAME` | Defaults for the component-name flags | `common/common.go` | [[10 - Installation Flavours]] |
| `argocd-<name>` executable in `PATH` | CLI plugin: `argocd <name> ...` runs it when no built-in command matches | `DefaultPluginHandler`, `cmd/argocd/commands/plugin.go`; `docs/user-guide/plugins.md` | [[08 - CI Integration and the argocd CLI]] |

## Logging in and local contexts

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd login SERVER` | `--username`, `--password` (`""`, prompted); `--sso` (`false`); `--sso-port` (`8085`); `--sso-launch-browser` (`true`); `--callback` (`""`); `--name` (context name, `""`); `--skip-test-tls` (`false`) | Logs in with a local account or SSO and writes a context to the local config | [[03 - Local Users, Accounts and API Tokens]], [[04 - SSO in Argo CD]] |
| `argocd relogin` | `--password`, `--sso-port` (`8085`), `--callback`, `--sso-launch-browser` (`true`) | Refreshes an expired token of the current context | [[04 - SSO in Argo CD]] |
| `argocd logout CONTEXT` | none | Removes the token of a context | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd context [CONTEXT]` (alias `ctx`) | `--delete` (`false`) | Lists contexts, switches to one, or deletes one | [[08 - CI Integration and the argocd CLI]] |
| `argocd configure` | `--prompts-enabled` (`false`) | Writes local CLI settings such as optional prompts | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd version` | `--client` (`false`); `--short` (`false`); `-o` (`wide`: `json`, `yaml`, `wide`, `short`) | Prints client and server versions | [[09 - Release Cadence, Support and Feature Maturity]] |
| `argocd completion SHELL` | none | Shell completion for `bash`, `zsh` or `fish` | [[08 - CI Integration and the argocd CLI]] |

## Accounts, tokens and permissions

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd account get-user-info` (alias `whoami`) | `-o` (`""`: `yaml`, `json`) | Shows who the server thinks you are, including groups | [[04 - SSO in Argo CD]] |
| `argocd account can-i ACTION RESOURCE SUBRESOURCE` | none | Asks the server whether the current user may do something | [[02 - The RBAC Model and Policy Language]] |
| `argocd account list` | `-o` (`wide`) | Lists local accounts | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd account get` | `--account`/`-a` (`""` = current); `-o` (`wide`) | Shows an account, its capabilities and tokens | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd account generate-token` | `--account`/`-a` (`""` = current); `--expires-in`/`-e` (`0s` = never expires); `--id` (`""` = random UUID) | Issues an API token for an account with the `apiKey` capability | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd account delete-token` | `--account`/`-a` | Revokes a token by ID | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd account update-password` | `--account` (`""` = current); `--current-password`; `--new-password` | Changes a local account password | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd account session-token` | `-o` (`""`, or `json`) | Prints the current session token | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd account bcrypt` | `--password` | Prints a bcrypt hash for `argocd-secret` | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd proj role create-token PROJECT ROLE` (alias `token-create`) | `--expires-in`/`-e` (`""` = no expiration); `--id`/`-i` (`""` = random UUID); `--token-only`/`-t` (`false`) | Issues a project role token | [[01 - AppProjects]], [[03 - Local Users, Accounts and API Tokens]] |
| `argocd proj role list-tokens PROJECT ROLE` | `--unixtime`/`-u` (`false`) | Lists a role's tokens by issued-at time | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd proj role delete-token PROJECT ROLE ISSUED-AT` | none | Revokes a project role token | [[03 - Local Users, Accounts and API Tokens]] |

> [!danger] Tokens never expire by default
> `account generate-token` defaults to `--expires-in 0s` and `proj role create-token` to an empty `--expires-in`; both produce tokens without an expiry. Always pass `--expires-in` ([[03 - Threat Model - Argo CD Control Plane]]).

## Creating and changing Applications

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd app create APPNAME` | All shared Application flags below; `--file`/`-f` (`""`, file, URL or `-`); `--upsert` (`false`); `--label`/`-l`; `--annotations`; `--set-finalizer` (`false`); `-N` | Creates an Application from flags or a manifest | [[02 - The Application Resource End to End]] |
| `argocd app set APPNAME` | Shared Application flags; `--source-position` (`-1`) or `--source-name` for multi-source apps | Changes spec fields of an existing Application | [[02 - The Application Resource End to End]] |
| `argocd app unset APPNAME` | `--parameter`/`-p`, `--values`, `--values-literal`, `--ignore-missing-value-files`, `--nameprefix`, `--namesuffix`, `--kustomize-version`, `--kustomize-namespace`, `--kustomize-image`, `--kustomize-replica`, `--ignore-missing-components`, `--plugin-env`, `--pass-credentials`, `--ref`; `--source-position` (`-1`), `--source-name` | Removes overrides from the spec | [[04 - Helm in Argo CD]], [[03 - Kustomize in Argo CD]] |
| `argocd app add-source APPNAME` | Shared Application flags | Appends a source to `spec.sources` | [[06 - Multiple Sources]] |
| `argocd app remove-source APPNAME` | `--source-position` (`-1`) or `--source-name` | Removes one source from a multi-source app | [[06 - Multiple Sources]] |
| `argocd app edit APPNAME` | `-N` | Opens the spec in `$EDITOR` and updates it | [[02 - The Application Resource End to End]] |
| `argocd app patch APPNAME` | `--patch` (`""`); `--type` (`json`: `json` or `merge`) | Patches the Application with a JSON or merge patch | [[02 - The Application Resource End to End]] |

### Shared Application flags

Defined once in `AddAppFlags` (`cmd/util/app.go`) and used by `app create`, `app set`, `app add-source` and `admin app generate-spec`. All default to empty or `false` unless stated.

| Group | Flags (default) | Chapter |
|---|---|---|
| Source | `--repo`, `--path`, `--revision` (branch, tag, commit or chart version), `--tag-prefix` (filter tags before a semver constraint), `--ref` (name for `$ref` values), `--source-name` | [[01 - Application Sources and Tool Detection]], [[06 - Multiple Sources]] |
| Destination | `--dest-server`, `--dest-name`, `--dest-namespace` | [[02 - The Application Resource End to End]] |
| Project and history | `--project`; `--revision-history-limit` (`10`); `--validate` (`true`, validates repo and cluster) | [[01 - AppProjects]], [[02 - The Application Resource End to End]] |
| Helm | `--helm-chart`, `--release-name`, `--values` (repeatable), `--values-literal-file`, `--ignore-missing-value-files`, `--helm-set`, `--helm-set-string`, `--helm-set-file`, `--helm-version`, `--helm-pass-credentials`, `--helm-skip-crds`, `--helm-skip-schema-validation`, `--helm-skip-tests`, `--helm-namespace`, `--helm-kube-version`, `--helm-api-versions`; `--parameter`/`-p` (parameter override) | [[04 - Helm in Argo CD]] |
| Kustomize | `--nameprefix`, `--namesuffix`, `--kustomize-version`, `--kustomize-image`, `--kustomize-replica`, `--kustomize-namespace`, `--kustomize-common-label`, `--kustomize-common-annotation`, `--kustomize-force-common-label`, `--kustomize-force-common-annotation`, `--kustomize-label-without-selector`, `--kustomize-label-include-templates`, `--kustomize-kube-version`, `--kustomize-api-versions`, `--ignore-missing-components` | [[03 - Kustomize in Argo CD]] |
| Directory and Jsonnet | `--directory-recurse`, `--directory-include`, `--directory-exclude`, `--directory-disable-extension-filter`, `--jsonnet-tla-str`, `--jsonnet-tla-code`, `--jsonnet-ext-var-str`, `--jsonnet-ext-var-code`, `--jsonnet-libs` | [[02 - Directories and Jsonnet]] |
| Plugin | `--config-management-plugin`, `--plugin-env` | [[07 - Config Management Plugins]] |
| Source hydrator (Beta) | `--dry-source-repo`, `--dry-source-revision`, `--dry-source-path`, `--sync-source-branch`, `--sync-source-path`, `--hydrate-to-branch` | [[09 - The Source Hydrator]] |
| Sync policy | `--sync-policy` (`manual`/`none` or `automated`/`auto`/`automatic`), `--auto-prune`, `--self-heal`, `--allow-empty`, `--sync-option` (repeatable; `!` prefix removes) | [[07 - Automated Sync, Self-Heal and Prune]], [[05 - Sync Options]] |
| Sync retry | `--sync-retry-limit` (`0`), `--sync-retry-backoff-duration` (`5s`), `--sync-retry-backoff-max-duration` (`3m0s`), `--sync-retry-backoff-factor` (`2`), `--sync-retry-refresh` (`false`) | [[07 - Automated Sync, Self-Heal and Prune]] |
| No effect | `--env` ("Application environment to monitor"): registered, but `opts.env` is never read at v3.6.3 | [[01 - Application Sources and Tool Detection]] |

## Inspecting Applications

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd app list` | `-o` (`wide`: `wide`, `name`, `json`, `yaml`); `--selector`/`-l`; `--project`/`-p`; `--repo`/`-r`; `--cluster`/`-c`; `--path`/`-P`; `-N` | Lists Applications with filters | [[02 - The Application Resource End to End]] |
| `argocd app get APPNAME` | `-o` (`wide`: `json`, `yaml`, `wide`, `tree`); `--refresh` (`false`); `--hard-refresh` (`false`); `--timeout` (`0`); `--show-operation`; `--show-params`; `--source-position` (`-1`), `--source-name` | Shows status; `--refresh` asks the controller to compare again first | [[01 - Refresh, Hard Refresh and Sync]] |
| `argocd app resources APPNAME` | `--orphaned` (`false`); `--output` (`""`, or `tree`, `tree=detailed`); `--project` | Lists managed (or orphaned) resources | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `argocd app manifests APPNAME` | `--source` (`git`, or `live`); `--revision`; `--revisions` with `--source-positions` or `--source-names`; `--local` (`""`); `--local-repo-root` (`.`) | Prints target (rendered) or live manifests | [[04 - The Repo Server]] |
| `argocd app get-resource APPNAME` | `--kind` (required); `--resource-name`; `--group`; `--filter-fields`; `--show-managed-fields` (`false`); `-o` (`wide`) | Prints the live manifest of a managed resource | [[07 - The Troubleshooting Playbook]] |
| `argocd app history APPNAME` | `-o` (`wide`, or `id`) | Shows `status.history` | [[02 - The Application Resource End to End]] |
| `argocd app logs APPNAME` | `--group`, `--kind`, `--namespace`, `--name`; `--container`/`-c`; `--follow`/`-f` (`false`); `--tail` (`0`); `--since-seconds` (`0`); `--until-time`; `--filter`; `--match-case`/`-m`; `--previous`/`-p` | Pod logs through the API server (RBAC `logs, get`) | [[04 - Logs, Tracing and Observability]] |

## Diffing

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd app diff APPNAME` | `--refresh`, `--hard-refresh` (`false`); `--revision` (`""`); `--revisions` with `--source-positions` or `--source-names`; `--local` (`""`); `--local-repo-root` (`/`); `--server-side-generate` (`false`); `--local-include` (`*.yaml`, `*.yml`, `*.json`, `*.tpl`, `Chart.lock`); `--server-side-diff` (`false`, but follows the app's `ServerSideDiff` annotation); `--server-side-diff-concurrency` (`-1` = unlimited); `--server-side-diff-max-batch-kb` (`250`); `--exit-code` (`true`); `--diff-exit-code` (`1`); `--ignore-normalizer-jq-execution-timeout` (`1s`) | Diffs live state against the target, a revision or local files | [[02 - How Diffing Works]], [[08 - CI Integration and the argocd CLI]] |

> [!warning] Exit codes of `app diff`
> The help says 2 on general errors. The code exits 20 on general errors (`errors.CheckError`), 1 on a diff (or `--diff-exit-code`), and 1 on some flag errors. Set `--diff-exit-code` to a value no other path uses ([[08 - CI Integration and the argocd CLI]]). `--local` without `--server-side-generate` prints a deprecation warning and does not support plugins.

## Syncing, waiting and rolling back

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd app sync [APPNAME... \| -l selector \| --project p]` | `--dry-run` (`false`); `--prune` (`false`); `--revision`; `--revisions` with `--source-positions`/`--source-names`; `--resource` (repeatable, `GROUP:KIND:NAME`, `!` prefix excludes); `--label` (repeatable); `--selector`/`-l`; `--project` | Starts a sync operation | [[01 - Refresh, Hard Refresh and Sync]], [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| | `--strategy` (`""`: `apply` or `hook`); `--force` (`false`); `--replace` (`false`); `--server-side` (`false`); `--apply-out-of-sync-only` (`false`) | Per-operation sync options; these replace the spec's options for this operation | [[05 - Sync Options]] |
| | `--retry-limit` (`0`); `--retry-backoff-duration` (`5s`); `--retry-backoff-max-duration` (`3m0s`); `--retry-backoff-factor` (`2`); `--retry-refresh` (`false`) | Retry policy for this operation | [[07 - Automated Sync, Self-Heal and Prune]] |
| | `--async` (`false`); `--timeout` (`0` = forever); `--preview-changes` (`false`); `--assumeYes` (`false`); `--info` (repeatable `key=value`); `-o` (`wide`: `json`, `yaml`, `wide`, `tree`, `tree=detailed`) | Waiting and output; without `--async` it waits for the operation, not for health | [[08 - CI Integration and the argocd CLI]] |
| | `--local` (`""`), `--local-repo-root` (`/`) | Sync from local files; refused when auto-sync is on unless `--dry-run` | [[01 - Refresh, Hard Refresh and Sync]] |
| `argocd app wait [APPNAME... \| -l selector]` | `--sync`, `--health`, `--operation`, `--suspended`, `--degraded`, `--delete`, `--hydrated` (all `false`; none set means sync + health + operation); `--resource` (repeatable); `--timeout` (`0` = forever); `-o` (`wide`) | Waits for conditions; returns at once if they already hold | [[08 - CI Integration and the argocd CLI]] |
| `argocd app terminate-op APPNAME` | `-N` | Terminates the running operation | [[01 - Refresh, Hard Refresh and Sync]] |
| `argocd app rollback APPNAME [ID]` | `--prune` (`false`); `--timeout` (`0`); `-o` (`wide`) | Syncs to a `status.history` entry (previous one if no ID); refused while auto-sync is on | [[07 - Automated Sync, Self-Heal and Prune]] |

## Acting on resources

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd app actions list APPNAME` | `--kind`, `--group`, `--resource-name`, `--namespace`; `--out`/`-o` (`""`, `yaml`, `json`) | Lists resource actions available on matching resources | [[10 - Resource Actions]] |
| `argocd app actions run APPNAME ACTION` | `--kind` (required); `--group`, `--resource-name`, `--namespace`; `--all` (`false`) | Runs a resource action (Lua) on matching resources | [[10 - Resource Actions]] |
| `argocd app patch-resource APPNAME` | `--patch` (required); `--kind` (required); `--patch-type` (`application/merge-patch+json`); `--resource-name`, `--group`, `--namespace`; `--all` (`false`); `--project` | Patches a live managed resource through the API server | [[10 - Resource Actions]] |
| `argocd app delete-resource APPNAME` | `--kind` (required); `--resource-name`, `--group`, `--namespace`; `--force` (`false`); `--orphan` (`false`); `--all` (`false`); `--project` | Deletes a live managed resource | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |

## Deleting Applications

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd app delete APPNAME` | `--cascade` (`true`); `--propagation-policy`/`-p` (`foreground`, or `background`); `--yes`/`-y` (`false`); `--selector`/`-l`; `--wait` (`false`) | Deletes the Application and, by default, its resources | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `argocd app confirm-deletion APPNAME` | `-N` | Confirms deletion or pruning of resources annotated to need confirmation | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |

## ApplicationSets

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd appset create FILE...` | `--upsert` (`false`); `--dry-run` (`false`, renders on the server without creating); `--wait` (`false`, blocks forever on errors); `-o` (`wide`); `-N` | Creates ApplicationSets | [[01 - ApplicationSet Controller Architecture]] |
| `argocd appset generate FILE` | `-o` (`wide`); `-N` | Renders the Applications a spec would produce | [[01 - ApplicationSet Controller Architecture]] |
| `argocd appset get APPSETNAME` | `-o` (`wide`); `--show-params` (`false`); `-N` | Shows an ApplicationSet and its status | [[01 - ApplicationSet Controller Architecture]] |
| `argocd appset list` | `-o` (`wide`); `--selector`/`-l`; `--project`/`-p`; `-N` | Lists ApplicationSets | [[01 - ApplicationSet Controller Architecture]] |
| `argocd appset delete NAME...` | `--yes`/`-y` (`false`); `--wait` (`false`); `-N` | Deletes ApplicationSets (and, per policy, their Applications) | [[06 - Controlling Resource Modification and Deletion]] |

## Projects

`argocd proj` has the alias `project`.

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd proj create PROJECT` | Shared project flags below; `--file`/`-f`; `--upsert` (`false`) | Creates an AppProject | [[01 - AppProjects]] |
| `argocd proj set PROJECT` | Shared project flags | Replaces the listed project fields | [[01 - AppProjects]] |
| `argocd proj get`, `list`, `edit`, `delete` | `-o` (`wide`) on `get` and `list` | Reads, edits or deletes projects | [[01 - AppProjects]] |
| `argocd proj add-destination PROJECT SERVER/NAME NAMESPACE` | `--name` (`false`: treat the second argument as a cluster name) | Adds a destination | [[01 - AppProjects]] |
| `argocd proj remove-destination PROJECT SERVER NAMESPACE` | none | Removes a destination | [[01 - AppProjects]] |
| `argocd proj add-source`, `remove-source PROJECT URL` | none | Adds or removes a permitted source repository | [[01 - AppProjects]] |
| `argocd proj allow-cluster-resource PROJECT GROUP KIND [NAME]` | `--list`/`-l` (`allow`) | Adds to the cluster allow list and removes from the deny list | [[01 - AppProjects]] |
| `argocd proj deny-cluster-resource PROJECT GROUP KIND` | `--list`/`-l` (`allow`) | Removes from the cluster allow list and adds to the deny list | [[01 - AppProjects]] |
| `argocd proj allow-namespace-resource PROJECT GROUP KIND` | `--list`/`-l` (`deny`) | Removes from the namespaced deny list (or adds to the allow list with `-l allow`) | [[01 - AppProjects]] |
| `argocd proj deny-namespace-resource PROJECT GROUP KIND` | `--list`/`-l` (`deny`) | Adds to the namespaced deny list (or removes from the allow list with `-l allow`) | [[01 - AppProjects]] |
| `argocd proj add-orphaned-ignore`, `remove-orphaned-ignore PROJECT GROUP KIND` | `--name` (`""`, name pattern) | Edits `orphanedResources.ignore` | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `argocd proj add-source-namespace`, `remove-source-namespace PROJECT NAMESPACE` | none | Edits `sourceNamespaces` | [[05 - Applications in Any Namespace]] |
| `argocd proj add-destination-service-account PROJECT SERVER NAMESPACE SERVICE_ACCOUNT` | `--service-account-namespace` (`""`) | Adds a `destinationServiceAccounts` entry (Beta) | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `argocd proj remove-destination-service-account PROJECT SERVER NAMESPACE SERVICE_ACCOUNT` | none | Removes one (four arguments) | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `argocd proj add-signature-key`, `remove-signature-key PROJECT KEY-ID` | none | Deprecated: "migrate to Source Integrity defined in AppProject manifest" | [[02 - Supply Chain and Source Integrity]] |

Shared project flags (`AddProjFlags`, `cmd/util/project.go`), all empty or `false` by default: `--description`, `--dest`/`-d` (`server,namespace`, repeatable), `--src`/`-s`, `--signature-keys`, `--orphaned-resources`, `--orphaned-resources-warn`, `--allow-cluster-resource`, `--deny-cluster-resource`, `--allow-namespaced-resource`, `--deny-namespaced-resource`, `--source-namespaces`, `--dest-service-accounts` (`server,namespace,service-account`).

### Project roles

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd proj role create PROJECT ROLE` | `--description` | Creates a role | [[01 - AppProjects]] |
| `argocd proj role list`, `get`, `delete` | `-o` (`wide`) on `list` | Reads or deletes roles | [[01 - AppProjects]] |
| `argocd proj role add-policy`, `remove-policy PROJECT ROLE` | `--action`/`-a` (`""`); `--permission`/`-p` (`allow`); `--object`/`-o` (`""`); `--resource`/`-r` (`applications`) | Edits a role's policy lines | [[02 - The RBAC Model and Policy Language]] |
| `argocd proj role add-group`, `remove-group PROJECT ROLE GROUP-CLAIM` | none | Binds an SSO group claim to the role | [[04 - SSO in Argo CD]] |
| Token commands | see [Accounts, tokens and permissions](#accounts-tokens-and-permissions) | | |

### Sync windows

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd proj windows add PROJECT` | `--kind`/`-k` (`allow` or `deny`); `--schedule` (cron); `--duration`; `--applications`, `--namespaces`, `--clusters` (comma-separated globs); `--manual-sync` (`false`); `--sync-overrun` (`false`); `--time-zone` (`UTC`); `--use-and-operator` (`false`); `--description` | Adds a window | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `argocd proj windows update PROJECT ID` | `--schedule`, `--duration`, `--applications`, `--namespaces`, `--clusters`, `--time-zone` (`UTC`), `--description` | Changes a window | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `argocd proj windows list PROJECT` | `-o` (`wide`) | Lists windows with their IDs | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `argocd proj windows delete PROJECT ID` | none | Deletes a window | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `argocd proj windows enable-manual-sync`, `disable-manual-sync`, `enable-sync-overrun`, `disable-sync-overrun PROJECT ID` | none | Toggles one window flag | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |

### Source integrity

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd proj source-integrity git policies list PROJECT` | none | Lists Git source integrity policies | [[02 - Supply Chain and Source Integrity]] |
| `argocd proj source-integrity git policies add PROJECT` | `--repo-url` (repeatable); `--gpg-mode` (`strict`, `head` or `none`); `--gpg-key` (repeatable) | Adds a policy | [[02 - Supply Chain and Source Integrity]] |
| `argocd proj source-integrity git policies update PROJECT POLICY_ID` | `--gpg-mode`; `--repo-url`, `--add-repo-url`, `--delete-repo-url`; `--gpg-key`, `--add-gpg-key`, `--delete-gpg-key`; `--yes`/`-y` | Changes a policy | [[02 - Supply Chain and Source Integrity]] |
| `argocd proj source-integrity git policies delete PROJECT POLICY_ID...` | `--yes`/`-y` (`false`) | Deletes policies | [[02 - Supply Chain and Source Integrity]] |

## Repositories, credentials, certificates and GPG keys

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd repo add REPOURL` | `--type` (`git`, or `helm`, `oci`); `--name` (required for Helm); `--project`; `--username`, `--password`, `--bearer-token`; `--ssh-private-key-path`; `--tls-client-cert-path`, `--tls-client-cert-key-path`; `--github-app-id`, `--github-app-installation-id`, `--github-app-private-key-path`, `--github-app-enterprise-base-url`; `--gcp-service-account-key-path`; `--use-azure-workload-identity`; `--azure-service-principal-*`; `--insecure-skip-server-verification` (`false`); `--insecure-ignore-host-key` (deprecated); `--enable-lfs`; `--enable-oci`; `--insecure-oci-force-http`; `--force-http-basic-auth`; `--proxy`, `--no-proxy`; `--depth` (`0` = full clone); `--webhook-manifest-cache-warm-disabled` (`false`); `--upsert` (`false`) | Registers a repository and its credentials | [[08 - Private Repositories and Credential Templates]] |
| `argocd repo get REPO` | `--project`; `-o` (`wide`); `--refresh` (`""`, or `hard`) | Shows a repository and its connection state | [[08 - Private Repositories and Credential Templates]] |
| `argocd repo list` | `-o` (`wide`); `--refresh` (`""`, or `hard`) | Lists repositories | [[08 - Private Repositories and Credential Templates]] |
| `argocd repo rm REPO...` | `--project` | Removes repositories | [[08 - Private Repositories and Credential Templates]] |
| `argocd repocreds add REPOURL` | `--type` (`git`); `--username`, `--password`, `--bearer-token`, `--ssh-private-key-path`, `--tls-client-cert-path`, `--tls-client-cert-key-path`, `--github-app-*`, `--gcp-service-account-key-path`, `--use-azure-workload-identity`, `--azure-service-principal-*`, `--azure-active-directory-endpoint`, `--enable-oci`, `--insecure-oci-force-http`, `--force-http-basic-auth`, `--proxy-url`; `--upsert` (`false`) | Adds a credential template matched by URL prefix | [[08 - Private Repositories and Credential Templates]] |
| `argocd repocreds list` | `-o` (`wide`) | Lists credential templates | [[08 - Private Repositories and Credential Templates]] |
| `argocd repocreds rm CREDSURL` | none | Removes a credential template | [[08 - Private Repositories and Credential Templates]] |
| `argocd cert add-ssh --batch` | `--batch` (mandatory); `--from` (`""` = stdin); `--upsert` (`false`) | Adds SSH known-hosts entries | [[08 - Private Repositories and Credential Templates]] |
| `argocd cert add-tls SERVERNAME` | `--from` (`""` = stdin); `--upsert` (`false`) | Adds TLS CA data for a repository host | [[08 - Private Repositories and Credential Templates]] |
| `argocd cert list` | `-o` (`wide`); `--cert-type` (`ssh`, `https`); `--hostname-pattern`; `--sort` | Lists certificates | [[08 - Private Repositories and Credential Templates]] |
| `argocd cert rm REPOSERVER` | `--cert-type`; `--cert-sub-type` | Removes certificates | [[08 - Private Repositories and Credential Templates]] |
| `argocd gpg add` | `--from`/`-f` | Imports a GPG public key | [[02 - Supply Chain and Source Integrity]] |
| `argocd gpg list`, `get KEYID`, `rm KEYID` | `-o` (`wide`) | Reads or removes GPG keys | [[02 - Supply Chain and Source Integrity]] |

## Clusters

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd cluster add CONTEXT` | `--kubeconfig`; `--name`; `--project`; `--namespace` (repeatable) and `--cluster-resources` (`false`); `--service-account` (`""`, creates `argocd-manager`); `--system-namespace` (`kube-system`); `--in-cluster` (`false`); `--cluster-endpoint` (`kubeconfig`, `kube-public` or `internal`); `--shard` (`-1`); `--label`, `--annotation`; `--proxy-url`, `--server-proxy-url`; `--aws-cluster-name`, `--aws-role-arn`, `--aws-profile`; `--exec-command`, `--exec-command-args`, `--exec-command-env`, `--exec-command-api-version`, `--exec-command-install-hint`; `--disable-compression` (`false`); `--upsert` (`false`); `--yes`/`-y` (`false`) | Without `--service-account`, installs the `argocd-manager` ServiceAccount and RBAC (after a confirmation prompt on a terminal) and registers the cluster; with it, uses that ServiceAccount's token | [[01 - Cluster Management and Credentials]] |
| `argocd cluster set NAME` | `--name`; `--namespace` (repeatable, `*` = all); `--label`, `--annotation` | Changes a registered cluster | [[01 - Cluster Management and Credentials]] |
| `argocd cluster get SERVER/NAME` | `-o` (`yaml`: `json`, `yaml`, `wide`, `server`) | Shows a cluster | [[01 - Cluster Management and Credentials]] |
| `argocd cluster list` | `-o` (`wide`) | Lists clusters and connection state | [[01 - Cluster Management and Credentials]] |
| `argocd cluster rm SERVER/NAME` | `--yes`/`-y` (`false`) | Removes cluster credentials | [[01 - Cluster Management and Credentials]] |
| `argocd cluster rotate-auth SERVER/NAME` | none | Rotates the bearer token of the ServiceAccount whose token the cluster Secret holds (`RotateAuth`, `server/cluster/cluster.go`) | [[01 - Cluster Management and Credentials]] |

## Admin commands (direct Kubernetes access)

`argocd admin` "requires direct Kubernetes access": it uses your kubeconfig, not the API server, and has its own `--logformat` (`json`) and `--loglevel` (`info`) (`NewAdminCommand`, `cmd/argocd/commands/admin/admin.go`).

| Command | Key flags (default) | What it does | Chapter |
|---|---|---|---|
| `argocd admin initial-password` | kubectl flags | Prints the initial `admin` password | [[03 - Local Users, Accounts and API Tokens]] |
| `argocd admin redis-initial-password` | kubectl flags | Creates the Redis password Secret if missing | [[07 - Redis and the Caching Layers]] |
| `argocd admin dashboard` | `--port` (`8080`); `--address` (`localhost`) | Runs the API server and UI locally in core mode | [[10 - Installation Flavours]] |
| `argocd admin export` | `--out`/`-o` (`-` = stdout); `--application-namespaces`, `--applicationset-namespaces` (default from `argocd-cmd-params-cm`); `--strip-status` (`false`) | Exports settings, Applications, projects and ApplicationSets | [[05 - Argo CD Disaster Recovery and Backups]] |
| `argocd admin import SOURCE` | `--dry-run` (`false`); `--prune` (`false`); `--ignore-tracking`; `--override-on-conflict`; `--stop-operation`; `--skip-resources-with-label`; `--application-namespaces`, `--applicationset-namespaces`; `--verbose` | Imports an export (`-` = stdin) | [[05 - Argo CD Disaster Recovery and Backups]] |
| `argocd admin settings validate` | `--group` (repeatable); parent flags `--argocd-cm-path`, `--argocd-secret-path`, `--load-cluster-settings` (`false`) | Validates `argocd-cm` and `argocd-secret` settings | [[09 - Configuration Surfaces]] |
| `argocd admin settings rbac can ROLE/SUBJECT ACTION RESOURCE [SUB-RESOURCE]` | `--policy-file`; `--default-role`; `--use-builtin-policy` (`true`); `--strict` (`true`); `--quiet`/`-q` | Evaluates an RBAC question offline or against the cluster ConfigMap | [[02 - The RBAC Model and Policy Language]] |
| `argocd admin settings rbac validate` | `--policy-file`; `--namespace` | Validates an RBAC policy | [[02 - The RBAC Model and Policy Language]] |
| `argocd admin settings resource-overrides ignore-differences RESOURCE_YAML` | parent settings flags | Shows which fields `ignoreDifferences` overrides remove | [[03 - Diff Customization and ignoreDifferences]] |
| `argocd admin settings resource-overrides ignore-resource-updates RESOURCE_YAML` | `--ignore-normalizer-jq-execution-timeout` (`1s`) | Shows which fields are ignored for resource updates | [[03 - Diff Customization and ignoreDifferences]] |
| `argocd admin settings resource-overrides health RESOURCE_YAML` | parent settings flags | Runs the health check on a file | [[09 - Health Assessment and Lua Health Checks]] |
| `argocd admin settings resource-overrides list-actions`, `run-action RESOURCE_YAML ACTION` | `--param` (repeatable) on `run-action` | Lists or runs a Lua action on a file | [[10 - Resource Actions]] |
| `argocd admin app get-reconcile-results PATH` | `--repo-server`; `--l` (selector); `--o` (`yaml`); `--refresh` (`false`); `--server-side-diff` (`false`) | Reconciles all apps and saves the results, for upgrade checks | [[02 - Upgrades and Breaking Changes]] |
| `argocd admin app diff-reconcile-results PATH1 PATH2` | none | Diffs two result files | [[02 - Upgrades and Breaking Changes]] |
| `argocd admin app generate-spec APPNAME` | Shared Application flags; `-o` (`yaml`); `--file`/`-f`; `--inline`/`-i` (`false`) | Prints an Application manifest without creating it | [[01 - Declarative Setup and Self-Management]] |
| `argocd admin proj generate-spec PROJECT` | Shared project flags; `-o` (`yaml`); `--inline`/`-i` | Prints an AppProject manifest | [[01 - Declarative Setup and Self-Management]] |
| `argocd admin proj generate-allow-list CLUSTERROLE_PATH PROJ_NAME` | `--out`/`-o` (`-`) | Builds a project allow list from a ClusterRole | [[01 - AppProjects]] |
| `argocd admin proj update-role-policy PROJECT_GLOB MODIFICATION ACTION` | `--resource`; `--scope`; `--role` (`*`); `--permission`; `--dry-run` (`true`) | Bulk-edits project role policies | [[02 - The RBAC Model and Policy Language]] |
| `argocd admin repo generate-spec REPOURL` | Repository flags; `-o` (`yaml`) | Prints a repository Secret | [[01 - Declarative Setup and Self-Management]] |
| `argocd admin cluster generate-spec CONTEXT` | Cluster flags; `--bearer-token`; `--generate-bearer-token` (`false`); `--service-account` (`argocd-manager`); `-o` (`yaml`) | Prints a cluster Secret | [[01 - Cluster Management and Credentials]] |
| `argocd admin cluster kubeconfig CLUSTER_URL OUTPUT_PATH` | kubectl flags | Writes a kubeconfig from a cluster Secret | [[07 - The Troubleshooting Playbook]] |
| `argocd admin cluster stats` | `--shard` (`-1`); `--replicas` (`0` = inferred); `--sharding-method` (`""` = from `argocd-cmd-params-cm`, else `legacy`); `--port-forward-redis` (`true`) | Per-cluster statistics and inferred shard | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |
| `argocd admin cluster shards` | same as `stats` | Per-shard summary | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |
| `argocd admin cluster enable-namespaced-mode PATTERN` | `--dry-run` (`true`); `--cluster-resources` (`false`); `--max-namespace-count` (`0`) | Restricts matching clusters to the namespaces in use | [[01 - Cluster Management and Credentials]] |
| `argocd admin cluster disable-namespaced-mode PATTERN` | `--dry-run` (`true`) | Reverts it | [[01 - Cluster Management and Credentials]] |
| `argocd admin notifications ...` | `--argocd-repo-server` (`argocd-repo-server:8081`); `--argocd-repo-server-plaintext` (`false`); `--argocd-repo-server-strict-tls` (deprecated) | Notification tools from notifications-engine: `template get`, `template notify`, `trigger get`, `trigger run` | [[02 - Notifications Internals and Troubleshooting]] |

> [!warning] Admin dry-run defaults differ
> `enable-namespaced-mode`, `disable-namespaced-mode` and `proj update-role-policy` default to `--dry-run true` and change nothing until you pass `--dry-run=false`. `admin import` defaults to `--dry-run false` and writes at once.

## Exit codes in one line each

| Path | Code | Chapter |
|---|---|---|
| `errors.CheckError` and `errors.Fatal(errors.ErrorGeneric, ...)` | 20 (`ErrorGeneric`, `util/errors/errors.go`) | [[08 - CI Integration and the argocd CLI]] |
| `log.Fatal` / `log.Fatalf` (failed sync phase, `%d resources require pruning`, flag misuse) | 1 | [[08 - CI Integration and the argocd CLI]] |
| `app diff` found a diff | `--diff-exit-code` (default 1) | [[08 - CI Integration and the argocd CLI]] |
| Missing arguments (help printed) | 1 for most commands, 2 for `app diff` | [[08 - CI Integration and the argocd CLI]] |

## Sources

- `argo-cd` `cmd/argocd/commands/root.go`, `NewCommand` (global flags), at v3.6.3
- `argo-cd` `cmd/argocd/commands/app.go`, `app_diff.go`, `app_actions.go`, `app_resources.go` (`app` subcommands, `defaultCheckTimeoutSeconds = 0`, `resourceFieldDelimiter`, `addServerSideDiffPerfFlags`), at v3.6.3
- `argo-cd` `cmd/argocd/commands/applicationset.go`, `project.go` (`addPolicyFlags`, `modifyResourceListCmd`), `project_role.go`, `projectwindows.go`, `project_source_integrity.go`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/account.go`, `bcrypt.go`, `login.go`, `relogin.go`, `logout.go`, `context.go`, `configure.go`, `version.go`, `completion.go`, `common.go` (`DefaultSSOLocalPort = 8085`), `plugin.go`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/repo.go`, `repocreds.go`, `cert.go`, `gpg.go`, `cluster.go`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/admin/*.go` (`admin.go`, `app.go`, `backup.go`, `cluster.go`, `dashboard.go`, `initial_password.go`, `notifications.go`, `project.go`, `project_allowlist.go`, `redis_initial_password.go`, `repo.go`, `settings.go`, `settings_rbac.go`), at v3.6.3
- `argo-cd` `cmd/argocd/commands/initialize/cmd.go`, `InitCommand`, at v3.6.3
- `argo-cd` `cmd/util/app.go` (`AddAppFlags`), `cmd/util/project.go` (`AddProjFlags`), `cmd/util/repo.go` (`AddRepoFlags`), `cmd/util/cluster.go` (`AddClusterFlags`), at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go` (`DefaultSyncRetryDuration` 5s, `DefaultSyncRetryMaxDuration` 3m, `DefaultSyncRetryFactor` 2, `RevisionHistoryLimit` 10), at v3.6.3
- `argo-cd` `common/common.go` (environment variable names, default component names, `DefaultRepoType`, `DefaultSystemNamespace`, `DefaultPortAPIServer`, `DefaultAddressAdminDashboard`, `DefaultRepoServerAddr`), at v3.6.3
- `argo-cd` `util/argo/normalizers/diff_normalizer.go`, `DefaultJQExecutionTimeout`, at v3.6.3
- `argo-cd` `util/clusterauth/clusterauth.go`, `ArgoCDManagerServiceAccount`, at v3.6.3
- `argo-cd` `util/config/env.go` (`LoadFlags`), `util/localconfig/localconfig.go` (`DefaultConfigDir`), `util/cli/cli.go` (`AddKubectlFlagsToSet`), `util/errors/errors.go` (`ErrorGeneric`), at v3.6.3
- `argo-cd` `docs/user-guide/plugins.md` and `docs/operator-manual/feature-maturity.md` at v3.6.3

**Next:** [[02 - Application and AppProject Field Reference]]
