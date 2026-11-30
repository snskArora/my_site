#argocd #operations #sync #promotion

# CI integration and the argocd CLI

> [!abstract] What you will learn
> - The two shapes of CI integration with Argo CD: a pipeline that only writes to Git and watches, and a pipeline that drives syncs through the CLI, and why the docs prefer the first.
> - How the `argocd` CLI finds its server and token (local config, environment, `ARGOCD_OPTS`, flags), and which transport options matter behind proxies.
> - Which credentials a pipeline should use (project role tokens, local account tokens, Dex token exchange, external OIDC tokens, `--core` mode) and what each one bypasses.
> - Exactly what `argocd app sync`, `argocd app wait`, `argocd app get --refresh` and `argocd app diff` wait for and when they return, traced through `cmd/argocd/commands` at v3.6.3.
> - The real exit codes, including the ones the help text gets wrong: `argocd app diff` exits 20 on general errors, not 2, and several commands exit 1 for failures that look like success to a careless script.
> - The traps that make pipelines report success too early or hang forever: the default timeout of 0, the early return of `app wait`, and a refresh timeout that silently falls back to stale data.

## The problem

Asha's pipeline builds `registry.example.com/guestbook:2.4.1`, and the team wants the pipeline to go red when the new version does not reach `staging` healthy. The first attempt is three lines: push the new tag to the config repository, run `argocd app sync guestbook-staging`, run `argocd app wait guestbook-staging`. It works for a week. Then a pipeline goes green although the pods still run `2.4.0`, because `app wait` returned before Argo CD had even noticed the commit. Another pipeline hangs for six hours, because a failed sync left the app `OutOfSync` and `app wait` has no timeout by default. A third reports a diff where there was none, because the script treated exit code 1 as "differences found".

The CLI is a thin client of the Argo CD API, and each command has precise semantics: what it waits for, what it considers done, and how it signals failure. Those semantics are in the source, and in a few places the help text disagrees with the code. This chapter is about using the CLI from automation correctly. Troubleshooting the things it reports is in [[07 - The Troubleshooting Playbook]]; the full command list is in [[01 - argocd CLI Cheatsheet]].

## Two shapes of CI integration

The CI automation guide describes the GitOps flow: build and push the image, update the manifests in Git, push, and then optionally sync. "If automated synchronization is configured for the application, this step is unnecessary" (`docs/user-guide/ci_automation.md` at v3.6.3). The user-management guide is blunter about pipelines that create or edit Applications: "committing those manifests to Git and letting Argo CD reconcile them is almost always the better path" (`docs/operator-manual/user-management/index.md`, section CI/CD Pipeline Authentication).

```mermaid
flowchart LR
    subgraph A["Shape A: write to Git, observe"]
        CI1["CI job"] -->|"commit new tag"| G1[("Config repo")]
        G1 -->|"webhook or poll"| AC1["Argo CD auto-sync"]
        CI1 -.->|"read-only: get --refresh, wait"| API1["Argo CD API"]
    end
    subgraph B["Shape B: drive the sync"]
        CI2["CI job"] -->|"commit new tag"| G2[("Config repo")]
        CI2 -->|"app sync, app wait"| API2["Argo CD API"]
        API2 --> AC2["Controller runs operation"]
    end
```

| | Shape A: write to Git, observe | Shape B: drive the sync |
|---|---|---|
| What CI needs in Argo CD | `applications, get` | `applications, get` and `applications, sync` (plus `override` for some flags) |
| Who decides when to apply | The controller (auto-sync) | The pipeline |
| Sync windows | Respected by auto-sync | A manual sync passes windows that allow manual syncs ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]) |
| Sync options | Taken from the spec | `--server-side`, `--replace` and `--apply-out-of-sync-only` replace the spec's options for that operation ([[01 - Refresh, Hard Refresh and Sync]]) |
| Rollback | Revert the commit | Revert the commit; `argocd app rollback` is refused while auto-sync is on |
| Risk if the CI token leaks | Read access | Sync access to every app the token covers |

Shape A keeps Git as the only write path, which is the point of GitOps ([[04 - Git as the Source of Truth]]). The pipeline still uses the CLI, but only to *observe*: wait until Argo CD has seen the commit, synced it and found it healthy. Shape B is common where teams want a pipeline step to own the deploy moment, or where auto-sync is off for an environment. It works, but every limitation in the table applies.

A third variant writes the sync operation directly with `kubectl` and needs no Argo CD token at all; it bypasses Argo CD RBAC and the API server's checks and inherits no sync options ([[01 - Refresh, Hard Refresh and Sync]]).

## How the CLI connects

The CLI is a gRPC client of the API server ([[03 - The API Server]]). Every invocation resolves a server address and a token, in this order of increasing precedence (`NewClient` in `pkg/apiclient/apiclient.go`, flags in `cmd/argocd/commands/root.go`):

1. **The local config file** written by `argocd login`: `$ARGOCD_CONFIG_DIR/config` if that variable is set, otherwise `~/.argocd/config` if the legacy directory exists, otherwise `$XDG_CONFIG_HOME/argocd/config` or `~/.config/argocd/config` (`DefaultConfigDir` in `util/localconfig/localconfig.go`). It holds the server, token and transport settings of the current context.
2. **Environment variables** `ARGOCD_SERVER` and `ARGOCD_AUTH_TOKEN` override the config file.
3. **Flags** (`--server`, `--auth-token` and the rest) override both. `ARGOCD_OPTS` supplies default values for the global flags: it is split with shell quoting rules and each `--flag value` pair becomes the flag's default (`LoadFlags` in `util/config/env.go`), so a value in `ARGOCD_OPTS` beats the matching environment variable, and an explicit flag beats both.

In CI, there is usually no config file: set `ARGOCD_SERVER` and `ARGOCD_AUTH_TOKEN` from the CI secret store, and put transport flags in `ARGOCD_OPTS`. If no server is found anywhere, the client fails with `Argo CD server address unspecified`.

Transport flags that matter in pipelines:

| Flag | Use |
|---|---|
| `--grpc-web` | "Useful if Argo CD server is behind proxy which does not support HTTP2." The usual fix for `rpc error: code = Unavailable desc = transport is closing` (`docs/faq.md`) |
| `--grpc-web-root-path` | gRPC-web under a path prefix |
| `--insecure` | Skips certificate verification. The FAQ says "Do not use `--insecure` in production" |
| `--server-crt` | Trust a specific server certificate instead |
| `--plaintext` | No TLS at all, for a server run with `--insecure` behind a TLS-terminating proxy you reach on a trusted network |
| `--header` / `-H` | Extra headers on every request, for example for an authenticating proxy in front of Argo CD |
| `--http-retry-max` | Retries for establishing the HTTP connection (default 0) |
| `--port-forward`, `--port-forward-namespace` | Port-forward to an `argocd-server` pod through the kubeconfig instead of using a URL |
| `--core` | No API server at all: "CLI talks directly to Kubernetes instead of talking to Argo CD API server" |

## Credentials for a pipeline

The CI guide lists five ways to authenticate without a browser (`docs/user-guide/ci_automation.md`, section Authentication in CI Pipelines). Each is covered in depth in [[03 - Local Users, Accounts and API Tokens]] and [[04 - SSO in Argo CD]]; the CI view is this:

| Method | What the pipeline holds | Scope | Watch out for |
|---|---|---|---|
| Project role token (`argocd proj role create-token`) | A JWT for one role in one AppProject | The role's own policies, plus `policy.default` and any `argocd-rbac-cm` line that names `proj:<project>:<role>`; the project docs say "They cannot be granted cluster-level or cross-project permissions" (`util/rbac/rbac.go`, see [[02 - The RBAC Model and Policy Language]]) | `--expires-in 0s` creates a token that never expires; rotating needs another valid credential |
| Local account token (`argocd account generate-token` on an account with `apiKey`) | A JWT for a local account | Whatever `argocd-rbac-cm` grants the account | "Without `--expires-in`, the generated token never expires" |
| Dex token exchange | The CI platform's OIDC identity token (OIDC: OpenID Connect, the identity layer on top of OAuth 2.0), exchanged for a Dex token at `/api/dex/token` | RBAC on the exchanged subject, which in v3.0 and later comes from `federated_claims.user_id` | Use a dedicated connector; scope the identity token's audience to Argo CD; write exact RBAC subjects, because the Dex endpoint is publicly reachable |
| External OIDC ID token | An ID token from the same provider Argo CD uses through `oidc.config` | RBAC on the token's subject and groups | Set `allowedAudiences` to a value unique to this Argo CD instance |
| `--core` mode | Kubernetes credentials | Kubernetes RBAC only | Bypasses Argo CD authentication and its RBAC enforcer; actions are not attributed to a named Argo CD user |

Token exchange (OAuth 2.0 Token Exchange, RFC 8693: a standard grant that trades one token for another) is the only method that needs no stored long-lived secret, because the CI platform issues a fresh identity token per job. The worked example for GitHub Actions is in `docs/operator-manual/user-management/github-actions.md`.

> [!warning] `--core` is not "Argo CD with a different login"
> In `--core` mode the CLI starts the API server logic in-process and uses your kubeconfig. The docs warn that it "bypasses Argo CD's authentication and its RBAC policy enforcer". The project's source and destination rules still apply at reconcile time, but an identity that can write `appprojects.argoproj.io` can widen the project first. Reserve it for highly trusted automation.

## What each command waits for

Most CI bugs come from assuming a command waits for something it does not. All four commands below share `waitOnApplicationStatus` and `checkAppWaitConditions` in `cmd/argocd/commands/app.go` at v3.6.3, configured differently.

| Command | Returns when | Default timeout | Failure exit |
|---|---|---|---|
| `argocd app sync APP` | The operation it started has finished (`watchOpts{operation: true}`), and the controller has reconciled once after it | `--timeout 0`: wait forever | 1 if the phase is not successful (`Operation has completed with phase: %s`) or if a full sync left resources needing pruning (`%d resources require pruning`); 20 for API errors |
| `argocd app sync APP --async` | Right after the API accepted the operation | n/a | 20 for API errors |
| `argocd app wait APP` | Sync status `Synced`, health `Healthy`, and no operation in progress (the defaults when no `--sync`, `--health`, `--operation` flag is given) | `--timeout 0`: wait forever | 20 on timeout or error; 20 early if a resource turns `Degraded` while waiting for health |
| `argocd app get APP --refresh` | The controller has processed the refresh request | `--timeout 0` | 20 for API errors |

Five consequences follow.

**`app sync` does not wait for health.** It waits for the operation, which itself waits for health only between sync waves ([[06 - Sync Phases, Waves and Hooks]]). A single-wave sync can finish `Succeeded` while pods are still starting. That is why the CI guide follows `argocd app sync` with `argocd app wait`.

**`app wait` returns immediately if the app already looks done.** Before watching, it checks the current state ("If the application already matches the desired wait conditions, return immediately"). Right after a push, before Argo CD has polled or received the webhook, the app is still `Synced` and `Healthy` on the *old* commit, so `app wait` succeeds at once. `app wait` never compares revisions. A pipeline in shape A must first make sure Argo CD has seen the commit (see the example).

**`app wait` does not fail on a failed sync.** With the default conditions it only checks sync status, health and whether an operation is in progress, not the operation's phase. After a failed sync the operation ends, the app stays `OutOfSync`, and `app wait` keeps waiting. With the default timeout of 0 it waits forever. Always pass `--timeout`, and read `status.operationState.phase` afterwards if you need the sync result.

**`app wait` fails fast on degradation.** While watching with the health condition, if a resource moves from a state other than `Unknown` or `Degraded` to `Degraded`, it returns `application '%s' health state has transitioned from %s to %s`, which exits 20. That is useful (a crash-looping pod fails the pipeline quickly) and surprising (a brief `Degraded` blip during a rollout fails it too).

**`app get --refresh --timeout` falls back silently.** When `--timeout` fires during a refresh, `NewApplicationGetCommand` retries once *without* refresh ("--timeout fired: retry once without refresh") and prints that result with exit 0. The data may be stale. Check the revision in the result rather than trusting the exit code.

## Exit codes

The CLI has three ways to exit with an error, and they produce different codes.

| Mechanism | Exit code | Where |
|---|---|---|
| `errors.CheckError(err)` and `errors.Fatal(errors.ErrorGeneric, ...)` | 20 (`ErrorGeneric` in `util/errors/errors.go`) | Most API and validation errors, timeouts of `app wait` |
| `log.Fatal` and `log.Fatalf` (logrus, the logging library the CLI uses) | 1: logrus's `Fatal` calls `Exit(1)` | Failed sync phase, pruning required, flag misuse such as `Unknown source name '%s'` or `No matching app resources found for resource filter: %v` |
| `os.Exit(n)` directly | As written | Help printed for missing arguments (1 for `sync`, `wait` and `get`; 2 for `diff`); `--diff-exit-code` when a diff is found |

For `argocd app diff`, the help text says "Returns the following exit codes: 2 on general errors, 1 when a diff is found, and 0 when no diff is found". The code disagrees. General errors go through `errors.CheckError` and exit **20**; exit 2 happens only when the number of arguments is wrong. Some flag-validation errors use `log.Fatal` and exit **1**, the same code as "diff found". The flag `--diff-exit-code` (default 1) exists for exactly this reason; its own description suggests using another code "if you want to differentiate from the generic exit code (20) returned by all CLI commands". In CI, set `--diff-exit-code` to a value no other path produces, such as 3, and treat every other non-zero code as an error.

> [!warning] Exit 1 is not one meaning
> For `argocd app sync`, exit 1 means "the sync ran and failed" or "you used the flags wrong". For `argocd app diff` with the default `--diff-exit-code`, it means "there is a diff" or "you used the flags wrong". Scripts that branch on exit codes must read the message too, or choose a distinct `--diff-exit-code`.

## Previewing changes in a pull request

A pull-request pipeline can show what a merge would change, without syncing.

- **`argocd app diff APP --revision <sha>`** asks the API server for manifests at that revision and diffs them against the live state. The revision must be fetchable from the Application's `repoURL`.
- **`argocd app diff APP --local <dir> --server-side-generate`** sends the local files to the server, which renders them with the repo server's tools and config management plugins. Without `--server-side-generate`, local diff renders in the CLI process, prints a deprecation warning, does not work with plugins, and drops Secrets from the comparison.
- **Plain `argocd app diff APP`** diffs the target state the controller computed at its last reconcile. Add `--refresh` (or `--hard-refresh`) to recompute first.
- **`--server-side-diff`** uses server-side diff; without the flag the CLI follows the Application's `ServerSideDiff=true` annotation ([[02 - How Diffing Works]]).

Every variant needs only `applications, get`. Client-side diff in the CLI hard-codes some normalisation settings differently from the controller, so the controller's status is the authority when they disagree ([[02 - How Diffing Works]]). For ApplicationSets, `argocd appset generate` renders the Applications a spec would produce ([[01 - ApplicationSet Controller Architecture]]).

## Getting the right CLI

The CLI and server are versioned together. The CI guide suggests downloading the CLI from the API server so that it "is always compatible with the Argo CD API server". At v3.6.3, `registerDownloadHandlers` in `server/server.go` serves the `argocd` binary found in the server container's `PATH`, which is a Linux binary for the server's own CPU architecture, at two routes: `/download/argocd-linux-<arch>` and `/download/argocd-linux`. Consequences:

- A CI runner of a different architecture (an `amd64` runner against an `arm64` server) gets the wrong binary from `/download/argocd-linux` and a 404 from `/download/argocd-linux-amd64`.
- macOS and Windows runners cannot use the download route at all; use the release assets from GitHub, pinned to the server's version.

The server rejects only very old clients: `clientConstraint = ">= " + common.MinClientVersion` with `MinClientVersion = "1.4.0"`, enforced by `userAgentEnforcer` in `util/grpc/useragent.go` with `unsatisfied client version constraint`. Anything newer is accepted, so version skew does not fail loudly. Pin the CLI to the server's minor version; `argocd version` prints both. Release lines and support windows are in [[09 - Release Cadence, Support and Feature Maturity]].

## Example

Asha's team uses shape A. Auto-sync is on for `guestbook-staging`; the pipeline commits the new tag to the config repository and then observes. The pipeline's credential is a project role token for a `ci` role that can only read Applications in `team-asha`.

The AppProject role (managed in Git like everything else):

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-asha
  namespace: argocd
spec:
  description: Applications owned by Asha's team
  sourceRepos:
    - https://git.example.com/team-asha/guestbook-config.git
  destinations:
    - name: staging
      namespace: guestbook
    - name: prod
      namespace: guestbook
  roles:
    - name: ci
      description: Read-only access for the CI pipeline, which only observes
      policies:
        - p, proj:team-asha:ci, applications, get, team-asha/*, allow
```

Ravi issues the token with an expiry and stores it as the CI secret `ARGOCD_AUTH_TOKEN`: `argocd proj role create-token team-asha ci --expires-in 720h`.

The deploy step, after the commit to the config repository has been pushed:

```bash
#!/usr/bin/env bash
set -euo pipefail

export ARGOCD_SERVER=argocd.example.com
export ARGOCD_OPTS="--grpc-web"
APP=guestbook-staging
SHA=$(git -C guestbook-config rev-parse HEAD)

# 1. Wait until Argo CD has compared against the pushed commit.
#    A refresh is a level 3 comparison and re-resolves the branch.
seen=""
for _ in $(seq 1 30); do
  rev=$(argocd app get "$APP" --refresh --timeout 60 -o json | jq -r '.status.sync.revision')
  if [ "$rev" = "$SHA" ]; then seen=yes; break; fi
  sleep 10
done
[ -n "$seen" ] || { echo "Argo CD never compared $APP against $SHA"; exit 1; }

# 2. Wait for the sync that auto-sync started, and for health. Always bound it.
argocd app wait "$APP" --timeout 900

# 3. app wait does not check the sync result or the revision: check both.
state=$(argocd app get "$APP" -o json)
phase=$(jq -r '.status.operationState.phase // "none"' <<<"$state")
synced=$(jq -r '.status.operationState.syncResult.revision // ""' <<<"$state")
if [ "$phase" != "Succeeded" ] || [ "$synced" != "$SHA" ]; then
  echo "last operation: phase=$phase revision=$synced, expected Succeeded at $SHA"
  jq -r '.status.operationState.message // ""' <<<"$state"
  exit 1
fi
echo "$APP is Synced and Healthy at $SHA"
```

What each step defends against:

- **Step 1** closes the early-return trap. It also survives the silent fallback of `--refresh --timeout`, because it checks the revision instead of the exit code. A commit that does not change this app's manifests still updates `status.sync.revision`, so the loop ends.
- **Step 2** bounds the wait. The refresh in step 1 runs `autoSync` before the controller removes the refresh annotation (`processAppRefreshQueueItem` in `controller/appcontroller.go`), so by the time `app get --refresh` returns, an auto-sync operation, if one was needed, is already on the Application and `app wait` waits for it. A crash-looping pod turns a resource `Degraded`, and `app wait` exits 20 early.
- **Step 3** catches a failed sync that `app wait` would otherwise have waited on until the timeout, and confirms the operation was for this commit, not an earlier one.

In shape B, steps 2 and 3 collapse into `argocd app sync "$APP" --timeout 600` (which exits 1 on a failed phase) followed by `argocd app wait "$APP" --health --timeout 900`, and the `ci` role needs `applications, sync` as well.

> [!info] Built from
> `docs/user-guide/ci_automation.md`, `docs/operator-manual/user-management/index.md` (CI/CD Pipeline Authentication) and `github-actions.md`, and `docs/user-guide/commands/argocd_app_wait.md`, `argocd_app_sync.md`, `argocd_app_diff.md`, `argocd_proj_role_create-token.md` at v3.6.3; the behaviour of each command from `cmd/argocd/commands/app.go` and `app_diff.go`. The AppProject was validated against the v3.6.3 CRD. The script is illustrative and uses only flags documented at v3.6.3 plus `jq`.

## Under the hood

All paths are in `argo-cd` at v3.6.3.

1. **Global flags and client.** `NewCommand` in `cmd/argocd/commands/root.go` defines the persistent flags, each defaulting to `config.GetFlag(<name>, <fallback>)`, where `config.GetFlag` reads the map that `LoadFlags` built from `ARGOCD_OPTS` at process start (`util/config/env.go`). Unknown words in `ARGOCD_OPTS` fail with `ARGOCD_OPTS invalid at '<word>'`. `NewClient` in `pkg/apiclient/apiclient.go` starts from the local config context, then applies `ARGOCD_SERVER`, the port-forward address, `--server`, `ARGOCD_AUTH_TOKEN` and `--auth-token`, in that order.
2. **`argocd app sync`.** `NewApplicationSyncCommand` in `cmd/argocd/commands/app.go` validates flag combinations (with `log.Fatal`, exit 1), resolves the target applications (names, `-l` selector or `--project`), optionally previews a diff (`--preview-changes`, with a confirmation prompt unless `--assumeYes`), builds an `ApplicationSyncRequest` (retry settings only if `--retry-limit` is greater than 0) and calls `appIf.Sync`; an error there, such as `another operation is already in progress` or a permission denial, exits 20. Unless `--async`, it calls `waitOnApplicationStatus` with `watchOpts{operation: true}`, then checks `opState.Phase.Successful()` and, for an application-wide sync that did not end `Synced`, `PruningRequired()`.
3. **`argocd app wait`.** `NewApplicationWaitCommand` calls `getWatchOpts`, which turns "no flags" into sync, health and operation. For each application it calls `waitOnApplicationStatus`. A context-cancellation error is reported with `log.Fatalf("timed out (%ds) waiting for app %q to match the expected conditions", ...)`; any other error goes to `errors.CheckError`.
4. **The wait loop.** `waitOnApplicationStatus` arms a timer only if `timeout != 0`. It reads the app once and returns at once if `checkAppWaitConditions` says the conditions hold and no operation is in progress. `checkAppWaitConditions` treats an operation as in progress if `app.Operation` is set, if `operationState.finishedAt` is empty, or if the operation finished after the last `reconciledAt` (so it waits for one reconciliation after a sync). Otherwise it watches the application with `WatchApplicationWithRetry`, re-checking on every event, and returns `application '%s' health state has transitioned from %s to %s` when a resource becomes `Degraded`. When the timer fires it prints "The command timed out waiting for the conditions to be met." and the loop ends with `timed out (%ds) waiting for app %q match desired state`, which `CheckError` turns into exit 20.
5. **`checkResourceStatus`.** Health passes if any requested health condition matches (`--health` for `Healthy`, `--suspended`, `--degraded`); sync passes on `Synced`; operation passes when `app.Operation` is nil; `--hydrated` passes when the Source Hydrator (Beta) has hydrated the current dry SHA ([[09 - The Source Hydrator]]).
6. **`argocd app diff`.** `NewApplicationDiffCommand` in `cmd/argocd/commands/app_diff.go` calls `Get` (with the refresh type from `--refresh` or `--hard-refresh`) and `ManagedResources`, chooses a target provider (`--revision`, `--revisions`, `--local` with or without `--server-side-generate`, or the controller's cached target state), normalises, diffs client-side or server-side, prints each resource diff, and calls `os.Exit(diffExitCode)` if `--exit-code` (default true) and any diff was found. Errors along the way use `errors.CheckError` (20) or `log.Fatal` (1).
7. **`argocd app get`.** `NewApplicationGetCommand` runs the `Get` call in a goroutine. If the `--timeout` timer cancels the context with `errGetTimedOut`, it calls `Get` again without a refresh and continues normally.
8. **Exit machinery.** `errors.Fatal` in `util/errors/errors.go` registers an exit handler that calls `os.Exit(exitcode)` and then calls logrus `Fatal`, whose `Exit(1)` runs the handlers first, so the custom code wins. A plain logrus `Fatal` has no handler registered and exits 1 (`Logger.Fatal` and `Logger.Exit` in logrus v1.10.2, the version in `go.mod`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pipeline green, cluster still on the old version | `app wait` returned immediately: the app was `Synced` and `Healthy` on the previous commit | Wait until `status.sync.revision` equals the pushed SHA before `app wait` |
| Pipeline hangs for hours | `--timeout` defaults to 0 on `sync`, `wait` and `get`; a failed sync left the app `OutOfSync` and `app wait` waits for `Synced` | Always pass `--timeout`; check `operationState.phase` after waiting |
| Pipeline green although the sync failed | Script used `app wait` only, or `app sync --async` | Check `status.operationState.phase` and `syncResult.revision`, or use `app sync` without `--async` |
| `argocd app diff` step "finds a diff" on a typo in a flag | Flag-validation errors exit 1 through `log.Fatal`, the same as the default `--diff-exit-code` | Set `--diff-exit-code 3` and treat 1 and 20 as errors |
| Script expects exit 2 from `argocd app diff` on errors, gets 20 | The help text is wrong; errors go through `CheckError` | Treat any code other than 0 and your diff code as an error |
| `argocd app get --refresh --timeout 30` returns old data with exit 0 | On timeout it silently retries without refresh | Compare the revision, not the exit code |
| `another operation is already in progress` (exit 20) in shape B | Auto-sync or a previous job already started an operation | Do not mix pipeline syncs with auto-sync on the same app, or wait for the operation first |
| `Cannot sync to <rev>: auto-sync currently set to <targetRevision>` | `--revision` with auto-sync on | Change `targetRevision` in Git instead |
| CLI sync dropped `CreateNamespace=true` | `--server-side`, `--replace` or `--apply-out-of-sync-only` replaced the spec's sync options | Put the options in the spec, or pass every option you need |
| `rpc error: code = Unavailable desc = transport is closing` | A proxy without HTTP/2 | `ARGOCD_OPTS="--grpc-web"` |
| `Argo CD server address unspecified` | No config file in the CI container and no `ARGOCD_SERVER` | Set `ARGOCD_SERVER` |
| `permission denied` with a project role token | The role's policy lacks the action, or the app is in another project | Check the role's policies; `argocd account can-i` with the token |
| Downloaded CLI fails with `exec format error` on the runner | `/download/argocd-linux` served the server's architecture | Download the pinned release asset for the runner's platform |
| A leaked CI token works months later | Token created without `--expires-in`, or with `0s` | Short expiries and rotation, or Dex token exchange |
| `app wait` fails during a normal rolling update | A resource briefly reported `Degraded`, which fails the wait at once | Fix the health check or readiness probes; wait on `--sync --operation` and check health separately if blips are expected |

## Debugging

- **Which server and token is the CLI using?** `argocd context` lists contexts from the config file; `argocd account get-user-info` prints the subject and groups the server sees for the current token (with `ARGOCD_AUTH_TOKEN` set, that is the token's identity).
- **Is the CLI compatible?** `argocd version` prints client and server versions.
- **Can this token do it?** `argocd account can-i sync applications team-asha/guestbook-staging`.
- **More output.** The global `--loglevel debug` raises the CLI's own logging.
- **What happened to the sync?** `argocd app get APP --show-operation`, or `-o json` and `.status.operationState` (`phase`, `message`, `syncResult.revision`, `syncResult.resources`). [[07 - The Troubleshooting Playbook]] maps messages to causes.
- **Server side.** The API server logs the request; the Application's Kubernetes events show `OperationStarted` (with `initiated sync to <revision>` for a CLI sync, or `Initiated automated sync to '<revision>'` for auto-sync) and `OperationCompleted`.
- **Metrics.** `argocd_app_sync_total` counts completed operations by phase; `argocd_app_info` shows sync and health per app ([[03 - Argo CD Metrics and Alerting]]).

## When to use each approach

| Situation | Use | Why |
|---|---|---|
| Environments that should follow Git | Shape A: commit, auto-sync, observe with `get --refresh` and `wait` | One write path; CI needs only read access |
| A pipeline must own the deploy moment, auto-sync off | Shape B: `app sync --timeout` then `app wait --health --timeout` | `app sync` exits 1 on a failed phase |
| CI has Kubernetes access but no Argo CD credential | Write `operation.sync` with kubectl | Works, but bypasses Argo CD RBAC; repeat sync options ([[01 - Refresh, Hard Refresh and Sync]]) |
| PR previews | `app diff --revision` or `--local --server-side-generate`, with a distinct `--diff-exit-code` | Read-only, rendered by the real repo server |
| CI platform issues OIDC tokens | Dex token exchange | No stored long-lived secret |
| Single-project pipeline, no OIDC | Project role token with an expiry | Role policies plus `policy.default` and any `proj:<project>:<role>` lines in `argocd-rbac-cm` |
| Creating or editing Applications from CI | Commit Application manifests to Git instead of `app create` or `app set` | Recommended by the docs; no write credential in CI |
| Trusted cluster automation without the API server | `--core` | Only for highly trusted identities; no Argo CD RBAC |

## Sources

- `argo-cd` `docs/user-guide/ci_automation.md` at v3.6.3
- `argo-cd` `docs/operator-manual/user-management/index.md` at v3.6.3 (CI/CD Pipeline Authentication)
- `argo-cd` `docs/operator-manual/user-management/github-actions.md` at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_app_sync.md`, `argocd_app_wait.md`, `argocd_app_diff.md`, `argocd_app_get.md`, `argocd_proj_role_create-token.md`, `argocd_account_can-i.md` at v3.6.3
- `argo-cd` `docs/faq.md` at v3.6.3 (`--grpc-web`, `--insecure`)
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (Source Hydrator: Beta)
- `argo-cd` `cmd/argocd/commands/root.go` at v3.6.3: `NewCommand` persistent flags
- `argo-cd` `cmd/argocd/commands/app.go` at v3.6.3: `NewApplicationSyncCommand`, `NewApplicationWaitCommand`, `NewApplicationGetCommand`, `getWatchOpts`, `waitOnApplicationStatus`, `checkAppWaitConditions`, `checkResourceStatus`, `defaultCheckTimeoutSeconds`
- `argo-cd` `cmd/argocd/commands/app_diff.go` at v3.6.3: `NewApplicationDiffCommand`, `newLiveManifestProvider`, `newDefaultTargetProvider`
- `argo-cd` `util/errors/errors.go` at v3.6.3: `ErrorGeneric`, `CheckError`, `Fatal`
- `argo-cd` `util/config/env.go` at v3.6.3: `LoadFlags`, `GetFlag`
- `argo-cd` `util/localconfig/localconfig.go` at v3.6.3: `DefaultConfigDir`, `DefaultLocalConfigPath`
- `argo-cd` `pkg/apiclient/apiclient.go` at v3.6.3: `NewClient`, `EnvArgoCDServer`, `EnvArgoCDAuthToken`
- `argo-cd` `server/server.go` at v3.6.3: `registerDownloadHandlers`, `clientConstraint`
- `argo-cd` `util/grpc/useragent.go` at v3.6.3: `userAgentEnforcer`; `common/common.go`: `MinClientVersion`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `processAppRefreshQueueItem`, `autoSync`
- `argo-cd` `go.mod` at v3.6.3 (`github.com/sirupsen/logrus v1.10.2`); logrus `logger.go` at v1.10.2: `Logger.Fatal`, `Logger.Exit` (https://github.com/sirupsen/logrus/blob/v1.10.2/logger.go)
- RFC 8693, OAuth 2.0 Token Exchange: https://www.rfc-editor.org/rfc/rfc8693

## Key takeaways

- Prefer the pipeline that writes to Git and only observes. It needs read access, and Git stays the only write path.
- `argocd app sync` waits for the operation, not for health. `argocd app wait` waits for `Synced`, `Healthy` and no operation, and never checks revisions or the sync result.
- `app wait` returns immediately if the app already looks done, so confirm `status.sync.revision` equals your commit first.
- Every waiting command defaults to `--timeout 0`, which means forever. Always pass a timeout.
- Exit 20 is the generic error code. Exit 1 comes from logrus `Fatal`: a failed sync phase, pruning required, or a misused flag. `argocd app diff` exits 20 on errors, not 2 as the help says; give it a distinct `--diff-exit-code`.
- `argocd app get --refresh --timeout` falls back to unrefreshed data with exit 0 on timeout.
- The CLI resolves server and token from the config file, then environment variables, then flags, with `ARGOCD_OPTS` supplying flag defaults.
- Pin the CLI to the server's version. The download route serves only Linux binaries for the server's own architecture.

## Common misconceptions

- **"`argocd app sync` returns when the app is healthy."** It returns when the operation finishes. Health is only waited on between waves.
- **"`argocd app wait` waits for my deploy."** It waits for a state. If that state already holds on the old commit, it returns at once.
- **"Non-zero from `argocd app diff` means there is a diff."** It may be an error (20) or a misused flag (1).
- **"The CLI refuses incompatible versions."** It only refuses clients older than 1.4.0.
- **"`--core` is just another way to log in."** It skips Argo CD's authentication and RBAC enforcer entirely.
- **"A CI pipeline needs sync permission to deploy with Argo CD."** With auto-sync, it needs only `get`, to observe.

## Self-check questions

1. Name three ways the CLI can learn the server address, and their precedence. Where does `ARGOCD_OPTS` fit?
2. Why can `argocd app wait` succeed immediately after a push even though nothing has been deployed? What does the example script do about it?
3. A shape B pipeline runs `argocd app sync guestbook-staging`. The sync's only wave applies a Deployment whose new pods crash-loop. What does `app sync` return, and why?
4. Your PR job runs `argocd app diff guestbook-staging --revision $SHA` and treats exit 1 as "changes found". List two situations in which it reports changes that do not exist.
5. What happens when `argocd app get APP --refresh --timeout 30` times out?
6. Why does the example's step 2 not miss an auto-sync operation that starts as a result of step 1's refresh?
7. Which CI credential needs no stored long-lived secret, and what two settings make it safe?

> [!success]- Answers
> 1. The local config file (from `argocd login`), the `ARGOCD_SERVER` environment variable, and the `--server` flag, in increasing precedence. `ARGOCD_OPTS` supplies the default value of `--server` (and other global flags), so it beats `ARGOCD_SERVER`; an explicit `--server` beats both. `--port-forward` also sets the address.
> 2. Before watching, `waitOnApplicationStatus` checks the current state and returns if the conditions already hold. Until Argo CD polls or receives the webhook, the app is `Synced` and `Healthy` on the old commit. `app wait` does not compare revisions. The script loops on `argocd app get --refresh` until `status.sync.revision` equals the pushed SHA.
> 3. Most likely exit 0. `app sync` waits only for the operation, and an operation whose last wave applied successfully finishes `Succeeded` without waiting for health. The crash loop shows up only if you run `app wait` with health afterwards (which exits 20 when the resource turns `Degraded`).
> 4. A misused flag that fails through `log.Fatal` (for example an unknown source name, or `--server-side-diff` with `--local` but without `--server-side-generate`) exits 1. Also, if the script also maps errors loosely, any non-zero code (20 for an unreachable server or a permission denial) may be read as "changes". Fix: `--diff-exit-code 3`.
> 5. The timer cancels the context; the command calls `Get` again without a refresh and prints that result with exit 0. The data may be from before the refresh.
> 6. In `processAppRefreshQueueItem`, `autoSync` writes the operation before `persistReconciliationStatus` removes the refresh annotation. `app get --refresh` returns only after the annotation is gone, so if auto-sync decided to sync, the operation is already set, and `app wait` (which waits for no operation in progress, and one reconciliation after it) waits for it.
> 7. Dex token exchange (or an external OIDC ID token). Make it safe with a dedicated Dex connector for CI and an identity token whose audience is scoped to this Argo CD, plus RBAC subjects that are exact `federated_claims.user_id` values.

## Exercises

1. Read `waitOnApplicationStatus` and `checkAppWaitConditions` in `cmd/argocd/commands/app.go` at v3.6.3. Write down every way the function can return, the error message for each, and the exit code the caller produces.
2. Read `NewApplicationDiffCommand` in `cmd/argocd/commands/app_diff.go`. List every `log.Fatal`, `errors.Fatal`, `errors.CheckError` and `os.Exit` call with its exit code, and propose a corrected help text.
3. Design the pipeline for a team that uses shape B for `prod` with auto-sync off and a sync window that allows manual syncs only on weekdays. Write the commands, the role's policies and what the pipeline does when the window blocks the sync.
4. Rewrite the example for a multi-source Application (`spec.sources`). Which field replaces `status.sync.revision`, and how do you know which source's revision to compare?
5. If you have a test instance: run `argocd app diff` with an unknown `--source-names` value and record the exit code. Then run it against a non-existent app and record that exit code.

## What changed in your mental model?

Before: the CLI is a remote control, and `sync` plus `wait` means "deploy and confirm". After: each command waits for a specific, narrow condition. `sync` waits for an operation, `wait` waits for a state that may already be true, and neither knows which commit you care about. Exit codes come from three different mechanisms and do not mean what the help text says. A reliable pipeline asks Argo CD the questions the CLI does not: has it seen my commit, did the operation for that commit succeed, and is the app healthy now.

## Can you explain this to a teammate?

A teammate's pipeline does `git push && argocd app sync app && argocd app wait app` and occasionally goes green on a broken deploy. Explain in two minutes the two reasons this happens (sync does not wait for health in a single wave, wait can return on the old commit) and the three checks you would add.

## Red-team this design

> Ravi gives every team's pipeline a single local account, `ci-bot`, with a token created by `argocd account generate-token --account ci-bot` and `p, ci-bot, applications, *, */*, allow` in `argocd-rbac-cm`. Pipelines run `argocd app create --upsert` from a manifest in the application repository, then `argocd app sync --force --replace --prune`, then `argocd app wait --timeout 0`. The CLI is downloaded from `https://argocd.example.com/download/argocd-linux-amd64` on every run. `ARGOCD_OPTS` is `--insecure`.

What can go wrong?

> [!success]- Discussion
> - **One shared, all-powerful, non-expiring token.** No `--expires-in`, so it never expires. `applications, *, */*` gives every pipeline create, update, delete, sync and override on every project's applications. One leaked CI log compromises every team.
> - **Application specs from application repositories.** `app create --upsert` lets anyone who can change a repository's pipeline file retarget an Application to any project, destination and source the token can reach. The project still limits sources and destinations, but `ci-bot` can be used against any project. Commit Applications to a platform-owned Git repository instead ([[01 - AppProjects]]).
> - **`--force --replace --prune` on every run.** Replace and force recreate objects (new cluster IPs, restarts), prune deletes whatever a broken render omitted, and the request's options replace the spec's sync options ([[05 - Sync Options]]).
> - **`--timeout 0` is forever.** A failed sync leaves the app `OutOfSync` and the job hangs until the CI platform kills it, holding a runner.
> - **The download route.** It serves only the server's architecture; an `arm64` server breaks every `amd64` runner, and a compromised API server image now also compromises every pipeline that downloads and runs its binary.
> - **`--insecure` disables certificate verification** for a connection that carries an all-powerful token, which invites a man-in-the-middle.
> - **Better:** shape A with per-project read-only role tokens with expiries (check `policy.default` is not broader than the role), or Dex token exchange with exact subjects; Applications in Git; bounded timeouts with revision and phase checks; a pinned CLI from release assets; a trusted certificate.

## Common interview and system-design question

*"How would you make a CI pipeline report reliably whether a change deployed through Argo CD succeeded?"* A strong answer keeps Git as the write path (commit, let auto-sync apply) and gives the pipeline read-only, short-lived credentials (project role token or OIDC token exchange). It explains that `argocd app wait` checks state, not revision, and can return on the old commit, so the pipeline first waits until `status.sync.revision` matches its commit (using `app get --refresh`), then waits with a bounded timeout, then checks `operationState.phase` and `syncResult.revision` because `wait` does not fail on a failed sync. Strong candidates mention the default timeout of 0, the real exit codes (20 generic, 1 from logrus fatal, `argocd app diff`'s help text being wrong), `--grpc-web` behind HTTP/1 proxies, and pinning the CLI to the server version.

## What to build next

Read [[09 - Release Cadence, Support and Feature Maturity]] to plan CLI and server upgrades together, then [[01 - argocd CLI Cheatsheet]] for the full command reference, and [[02 - Environment Promotion Patterns]] for how pipelines like this one move a change from `staging` to `prod`.

**Next:** [[09 - Release Cadence, Support and Feature Maturity]]
