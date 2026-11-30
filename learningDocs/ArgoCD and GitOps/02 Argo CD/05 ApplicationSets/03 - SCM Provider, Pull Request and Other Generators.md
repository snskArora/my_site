#argocd #applicationset #secrets #repo-layout

# SCM provider, pull request and other generators

> [!abstract] What you will learn
> - How the SCM provider generator discovers repositories and branches across seven providers, how its filters really combine, and which parameters it emits.
> - How the pull request generator turns open pull requests into preview environments, provider by provider, and where a missing filter deploys more than you meant.
> - Where these generators find their credentials (`tokenRef`, `appSecretName`, `caRef`), and the controller flags that restrict them: `--enable-scm-providers`, `--allowed-scm-providers`, `--token-ref-strict-mode`.
> - The cluster decision resource generator (duck typing), the plugin generator (an HTTP contract), and the OCI generator (the Git generator for OCI artifacts).
> - How the ApplicationSet controller's own webhook works end to end: providers, secrets, status codes, queue, and exactly which generators each event refreshes.
> - The failure modes that silently delete Applications or exhaust API rate limits, and how to debug each generator.

## The problem

Asha's team opens ten pull requests a day against `shop/checkout`, and reviewers want each one running in its own namespace before merge. Ravi's platform team wants every new repository in the `shop` organisation that contains a `deploy/` directory to get an Application automatically. A third team already has a placement engine that decides which clusters should run a workload, and a fourth keeps the list of tenants in an internal service, not in Git.

None of that data lives in a static list, in Argo CD's cluster Secrets or in a Git directory tree, so the generators of [[02 - List, Cluster and Git Generators]] cannot see it. The generators in this chapter read it from SCM provider APIs (SCM, source code management: GitHub, GitLab, Bitbucket, Gitea, Azure DevOps, AWS CodeCommit), from arbitrary Kubernetes resources, from an HTTP service you write, and from OCI artifacts (OCI, the Open Container Initiative, whose image and distribution specifications registries implement). Because they call external APIs with credentials, they are also the generators with the sharpest security edges; the full threat analysis is in [[08 - ApplicationSet Security]] and [[06 - Threat Model - ApplicationSets with SCM Generators]]. This chapter also covers the ApplicationSet webhook, which [[12 - Reconciliation Timing and Webhooks]] points here for.

## What the API-backed generators share

```mermaid
flowchart LR
    AS["ApplicationSet (namespace N)"] --> G["SCM provider or pull request generator"]
    G -->|"tokenRef, caRef: Secret or ConfigMap in N"| K["Kubernetes API"]
    G -->|"appSecretName: repo-creds Secret in Argo CD namespace"| K
    G -->|"api URL checked against --allowed-scm-providers"| API["SCM API (HTTPS, optional --scm-proxy-url)"]
    API --> P["repos, branches or pull requests"]
    P --> F["filters"]
    F --> PS["parameter sets"]
```

- **Off switch.** `--enable-scm-providers` (`applicationsetcontroller.enable.scm.providers`, default `true`). When `false`, both generators fail with "scm providers are disabled".
- **API allow-list.** `--allowed-scm-providers` (`applicationsetcontroller.allowed.scm.providers`, default empty, meaning all). `ScmProviderAllowed` in `applicationset/generators/scm_provider.go` compares the generator's custom `api` URL with the list by exact string equality, so scheme and trailing slash matter. A generator that sets no `api` (using the provider's public default) always passes, and providers with no `api` field (Bitbucket Cloud and AWS CodeCommit in the SCM provider generator) are never checked. A rejected URL fails with `scm provider "<url>" not allowed, must use one of the following: ...`. The controller refuses to start with ApplicationSets in other namespaces enabled unless this list is set or SCM providers are disabled ([[01 - ApplicationSet Controller Architecture]]).
- **Credentials.** `tokenRef`, `basicAuth.passwordRef`, `bearerToken.tokenRef`, `appPasswordRef` and `accessTokenRef` name a Secret and key, read by `utils.GetSecretRef` (`applicationset/utils/kubernetes.go`) from the *ApplicationSet's* namespace. With `--token-ref-strict-mode` (`applicationsetcontroller.enable.tokenref.strict.mode`, default `false`) the Secret must also carry the label `argocd.argoproj.io/secret-type: scm-creds`, otherwise "is not a valid SCM creds secret". `caRef` reads trusted CA certificates from a ConfigMap key in the same namespace. GitHub's `appSecretName` is different: it names a repository credential template Secret (the `repo-creds` format, [[08 - Private Repositories and Credential Templates]]) that is looked up in the Argo CD namespace through `util/github_app/repos.go`, `GetAuthSecret`.
- **TLS and proxy.** `--scm-root-ca-path` adds a root CA file for providers that support it, per-generator `insecure: true` skips verification where offered, and `--scm-proxy-url` with `--scm-no-proxy` sends SCM API traffic (not Kubernetes traffic) through an HTTP proxy.
- **Polling.** Both default to 30 minutes (`DefaultSCMProviderRequeueAfter`, `DefaultPullRequestRequeueAfter`), overridable per generator with `requeueAfterSeconds`. Provider APIs are rate limited, and every poll is a set of API calls.
- **Values.** Both accept `values`, rendered against their own parameters and exposed as `values.<key>`, exactly like the Cluster and Git generators.

> [!danger] A credential reference is a capability
> Whoever can write an ApplicationSet can make the controller read any Secret key in that ApplicationSet's namespace and send it as an `Authorization` header to the `api` URL in the generator. The docs say ApplicationSets "can read Secrets in the Argo CD namespace and send them to arbitrary URLs (e.g. URL provided for the `api` field) as auth headers" and conclude that "only admins" may create, update or delete ApplicationSets (`docs/operator-manual/applicationset/Security.md`). Set `allowed.scm.providers` and token strict mode even when only admins write ApplicationSets.

## The SCM provider generator

The SCM provider generator lists the repositories of an organisation, group, workspace or project, optionally every branch of each, filters them, and emits one parameter set per remaining repository-branch pair.

### Providers

| Provider block | Scope field(s) | Auth | Custom `api` | `labels` parameter from |
|---|---|---|---|---|
| `github` | `organization` | `tokenRef`, or `appSecretName` (GitHub App) | Yes (GitHub Enterprise) | Repository topics |
| `gitlab` | `group` (ID recommended, or full path), `includeSubgroups`, `includeSharedProjects` (default true), `topic`, `includeArchivedRepos` | `tokenRef`; `caRef`, `insecure` | Yes | Repository topics |
| `gitea` | `owner`, `excludeArchivedRepos` | `tokenRef`; `insecure` | Yes (required) | Repository labels |
| `bitbucketServer` | `project` | `basicAuth` or `bearerToken`, or none; `caRef`, `insecure` | Yes (required) | Not supported |
| `azureDevOps` | `organization`, `teamProject` | `accessTokenRef` (PAT) | Yes | Not supported |
| `bitbucket` (Cloud) | `owner` (workspace), `user` | `appPasswordRef` | No | Not supported |
| `awsCodeCommit` | `tagFilters`, `region`, `role` | The controller's AWS identity, optionally assuming `role` | No | Not documented |

Every provider has `allBranches` (default `false`: only the default branch). GitHub, Gitea and GitLab have archived-repository switches. The docs title the CodeCommit section "AWS CodeCommit (Alpha)"; `docs/operator-manual/feature-maturity.md` does not list it.

`cloneProtocol` selects which URL becomes the `url` parameter. For GitHub, GitLab, Gitea and Bitbucket Server, empty or `ssh` gives the SSH clone URL and `https` the HTTPS one; CodeCommit also accepts `https-fips`; Bitbucket Cloud defaults to `ssh` and accepts the names of its clone links; Azure DevOps always uses the repository's remote URL. The generator does not register the repository with Argo CD: the generated Application needs repository credentials for that URL like any other ([[08 - Private Repositories and Credential Templates]]).

### Filters, as the code applies them

Each `filters[]` entry may set `repositoryMatch` (regex on the repository name), `labelMatch` (regex that must match at least one label), `branchMatch` (regex on the branch name), `pathsExist` and `pathsDoNotExist` (paths that must or must not exist on the branch). All conditions in one entry must pass.

How several entries combine is more subtle than the docs suggest. `compileFilters` in `applicationset/services/scm_provider/utils.go` classifies each entry as a *repository filter* (only `repositoryMatch` or `labelMatch` set) or a *branch filter* (any of `branchMatch`, `pathsExist`, `pathsDoNotExist` set). `ListRepos` then:

1. Lists all repositories (`provider.ListRepos`).
2. If any repository filters exist, keeps repositories that match *at least one* of them.
3. Expands each kept repository into branches (`GetBranches`: the default branch, or all branches with `allBranches`).
4. If any branch filters exist, keeps repository-branch pairs that match *at least one* of them (each branch filter re-checks all its own conditions, including any `repositoryMatch` in it).

So entries of the same kind are ORed, but the repository stage and the branch stage are ANDed. The docs' sentence "If multiple filters are present, any can match for a repository to be included" (`Generators-SCM-Provider.md`, "Filters") holds when all entries are of one kind, as in the docs' own example. With `[{repositoryMatch: ^api-}, {pathsExist: [helm]}]`, the code includes only `api-*` repositories that also contain `helm`, not "either". The code wins; put every condition for one case into a single entry.

`pathsExist` and `pathsDoNotExist` cost one API call per path per branch (`RepoHasPath`; for GitHub, a contents lookup at that branch where 404 means absent). With `allBranches: true` on a large organisation that is thousands of calls per poll.

### Parameters

From `SCMProviderGenerator.GenerateParams`:

| Parameter | Value |
|---|---|
| `organization` | Organisation, group, workspace or project |
| `repository` | Repository name |
| `repository_id` | Provider's repository ID |
| `url` | Clone URL per `cloneProtocol` |
| `branch` | Branch (the default branch unless `allBranches`) |
| `branchNormalized` | `branch` sanitized to `[-a-z0-9.]` |
| `sha`, `short_sha`, `short_sha_7` | Branch head commit, and its first 8 and 7 characters |
| `labels` | Comma-separated labels or topics (a string, even with Go templates) |
| `values.<key>` | From `values` |

## The pull request generator

The pull request generator lists pull requests (merge requests on GitLab) of *one* repository and emits one parameter set per pull request that passes its filters. The canonical use is a preview environment per pull request, deleted when the pull request no longer qualifies.

### Providers

| Provider block | Repository | Auth | Server-side filtering | Notes |
|---|---|---|---|---|
| `github` | `owner`, `repo` | `tokenRef` or `appSecretName` | `labels`: must contain **all** listed labels | `api` for GitHub Enterprise |
| `gitlab` | `project` (ID or path) | `tokenRef`; `caRef`, `insecure` | `labels`; `pullRequestState` | Default state is **all states** |
| `gitea` | `owner`, `repo`, `api` | `tokenRef`; `insecure` | `labels` | Lists open pull requests |
| `bitbucketServer` | `project`, `repo`, `api` | `basicAuth`, `bearerToken` or none; `caRef`, `insecure` | None (no labels) | |
| `bitbucket` (Cloud) | `owner`, `repo`, optional `api` | `basicAuth`, `bearerToken` or none | None (no labels) | |
| `azuredevops` | `organization`, `project`, `repo` | `tokenRef` | `labels` | |

> [!warning] GitLab returns closed and merged requests by default
> `pullRequestState` is optional and the docs state its default is "all states"; the code sets the API's `state` only when the field is non-empty (`applicationset/services/pull_request/gitlab.go`). Without `pullRequestState: opened`, merged and closed merge requests keep their preview environments.

### Filters and lifecycle

`filters[]` entries may set `branchMatch` (source branch), `targetBranchMatch` and `titleMatch`, all regular expressions. Conditions in one entry are ANDed and entries are ORed (`ListPullRequests` in `applicationset/services/pull_request/utils.go`); unlike the SCM provider generator there is only one stage. Provider-side `labels` are applied first, while listing.

The lifecycle follows from the reconcile loop ([[01 - ApplicationSet Controller Architecture]]): "An Application will be generated when a Pull Request is discovered when the configured criteria is met ... Application will be removed when a Pull Request no longer meets the specified criteria" (`Generators-Pull-Request.md`, "Lifecycle"). Removing a label, merging, closing or retitling a pull request deletes its Application under the default `sync` policy, and the resources go with it if the template sets the resources finalizer, which is usually what you want for previews.

If the repository itself returns 404, every provider reports a repository-not-found error. By default that fails generation (nothing changes). With `continueOnRepoNotFoundError: true` the generator logs "Skipping params generation for this repository since it was not found." and returns zero parameter sets, which deletes all of that generator's Applications.

### Parameters

From `PullRequestGenerator.GenerateParams` (`applicationset/generators/pull_request.go`):

| Parameter | Value |
|---|---|
| `number` | Pull request number, as a string |
| `title`, `author` | Title and author login |
| `branch`, `target_branch` | Source and target branch |
| `branch_slug`, `target_branch_slug` | Branch names slugified for DNS labels (RFC 1123, the Internet standard whose host-name rules Kubernetes names follow): lowercase, `_` becomes `-`, truncated to 50 characters "to give room to append/suffix-ing it with 13 more characters" |
| `head_sha`, `head_short_sha`, `head_short_sha_7` | Head commit of the source branch, and its first 8 and 7 characters |
| `labels` | List of labels; only with `goTemplate: true` |
| `values.<key>` | From `values` |

Use `head_sha` as `targetRevision`, not `branch`: the Application then pins exactly the commit that was listed, and a new push changes the parameter, which changes the Application spec, which triggers a refresh ([[01 - Refresh, Hard Refresh and Sync]]). Use `number` or `branch_slug` in names and namespaces, never raw `branch`, which may contain `/` and uppercase.

> [!danger] A pull request is untrusted input
> The preview Application deploys whatever the pull request's head commit contains, with the permissions of the template's project and destination. Anyone who can open a pull request that passes the filters gets their manifests applied, including manifests that mount Secrets or create RBAC if the project allows those kinds. Restrict with labels only maintainers can set, a dedicated AppProject with narrow `destinations` and resource allow-lists, and a fixed `project` in the template. The docs require that "only admins may create PRs" when `project` is templated. Threat analysis: [[06 - Threat Model - ApplicationSets with SCM Generators]].

## The cluster decision resource generator

Some platforms already decide placement elsewhere. Open Cluster Management's `PlacementDecision`, for example, writes the chosen clusters into its status. The cluster decision resource generator (`clusterDecisionResource`, implemented by `DuckTypeGenerator` in `applicationset/generators/duck_type.go`) reads such a resource without knowing its schema: *duck typing*, here meaning "anything with a list of cluster names at a known status key".

Configuration is split between a ConfigMap, written once per resource type, and the generator:

| Where | Key | Meaning |
|---|---|---|
| ConfigMap (Argo CD namespace) | `apiVersion` | Group and version, for example `cluster.open-cluster-management.io/v1beta1` (must contain `/`) |
| ConfigMap | `kind` | Used as the *resource* name in the dynamic client's GroupVersionResource, so it must be the plural lowercase resource, for example `placementdecisions` |
| ConfigMap | `statusListKey` | Key of the list under `status` (default `clusters`) |
| ConfigMap | `matchKey` | Key in each list entry whose value is an Argo CD cluster *name* |
| Generator | `configMapRef` | Name of that ConfigMap |
| Generator | `name` *or* `labelSelector` | Which resource(s) to read; exactly one must be set |
| Generator | `requeueAfterSeconds` | Poll interval, default 3 minutes |
| Generator | `values` | Extra parameters, copied as is (not rendered as templates, unlike the other generators) |

`GenerateParams` lists the resources in the Argo CD namespace through a dynamic client, concatenates every `status.<statusListKey>` list, and for each entry looks up the Argo CD cluster whose name equals the entry's `matchKey` value (`findCluster`, using the cluster informer plus the built-in `in-cluster`). Entries naming unknown clusters are skipped. Each match yields `name` and `server` of the cluster plus every key of the status entry as a string.

Three behaviours to know:

- **RBAC.** The shipped ApplicationSet controller Role and ClusterRole grant no access to third-party resources. You must grant `list` on the decision resource to the `argocd-applicationset-controller` ServiceAccount yourself (derived from `manifests/base/applicationset-controller/argocd-applicationset-controller-role.yaml` at v3.6.3).
- **Errors versus empty.** No matching resource is an error ("no clusterDecisionResources found"), which leaves Applications untouched. But a ConfigMap without `matchKey`, or resources whose status lacks the list, return zero parameter sets *without* an error, and zero parameter sets delete every Application of that generator.
- **Freshness.** It is not watched and not webhook-driven; changes in the decision resource are seen at the next poll.

## The plugin generator

The plugin generator asks an HTTP service you run for parameters. The docs frame it as complementary, not a replacement for Git: "The concept of the plugin should not undermine the spirit of GitOps by externalizing data outside of Git" (`Generators-Plugin.md`).

```mermaid
sequenceDiagram
    participant C as ApplicationSet controller
    participant K as Kubernetes API (Argo CD namespace)
    participant P as Plugin service
    C->>K: get ConfigMap configMapRef.name (baseUrl, token, requestTimeout)
    C->>K: get Secret named by token ($key or $secret:key)
    C->>P: POST baseUrl/api/v1/getparams.execute, Bearer token
    Note right of C: body applicationSetName and input.parameters
    P-->>C: output.parameters list
    C->>C: one parameter set per item, plus generator.input.parameters and values
```

The contract, from `applicationset/services/plugin/plugin_service.go` and `applicationset/generators/plugin.go`:

- **ConfigMap** (named by `configMapRef.name`, read from the Argo CD namespace): `baseUrl` (required), `token` (required, must start with `$`), optional `requestTimeout` in seconds (default 30, from `services/internal/http/client.go`).
- **Token**: `$plugin.myplugin.token` reads that key from `argocd-secret`; `$another-secret:plugin.myplugin.token` reads it from `another-secret`, both in the Argo CD namespace (`plugin.ParseSecretKey`, `PluginGenerator.getToken`). The docs require the label `app.kubernetes.io/part-of: argocd` on such a Secret; `getToken` itself reads the Secret by name and does not check the label at v3.6.3, so treat the label as the documented contract.
- **Request**: `POST <baseUrl>/api/v1/getparams.execute`, `Content-Type: application/json`, `Authorization: Bearer <token>`, `User-Agent: argocd-applicationset`, body `{"applicationSetName": "...", "input": {"parameters": {...}}}` where `parameters` is the generator's `input.parameters`, any JSON.
- **Response**: `{"output": {"parameters": [ {...}, {...} ]}}`, one object per Application. A status outside 2xx fails generation with "API error with status code ...".
- **Parameters**: each returned object (flattened with dots when `goTemplate` is false), plus `generator.input.parameters` echoing the input, plus `values.<key>`.
- **Polling**: 30 minutes by default (`DefaultPluginRequeueAfter`). The webhook also refreshes plugin-backed ApplicationSets on every event it recognises (below).

The plugin is a trust boundary: it decides what the ApplicationSet generates. Run it in-cluster, authenticate it with the token, and make it return an error, not an empty list, when its own backend fails, since an empty list deletes Applications.

## The OCI generator

The OCI generator is the Git generator for OCI artifacts: the same `directories` and `files` subtypes, the same parameters (`path`, `path.basename`, `path.segments`, `path.filename` and normalized forms), `pathParamPrefix` and `values`, implemented by the same functions in `applicationset/generators/repo_path_utils.go` ([[02 - List, Cluster and Git Generators]]). Only the listing differs: `OciGenerator.listDirectories` and `getFiles` call the repo server's `GetOciDirectories` and `GetOciFiles`, which pull and extract the artifact ([[05 - OCI Sources]]).

| | Git generator | OCI generator |
|---|---|---|
| Source | `repoURL` of a Git repository, `revision` branch, tag or SHA | `repoURL` `oci://registry/repo`, `revision` tag, digest or semver constraint |
| Credentials | Repository Secrets | Repository Secrets with `enableOCI: true` (`Generators-OCI.md`, "Authentication") |
| Source integrity | AppProject GnuPG policy when `project` is fixed | Not supported: `resolveSourceIntegrity` returns nil ("OCI signature verification is not yet supported"); the docs list cosign verification as a known limitation |
| Default poll | 3 minutes | 3 minutes |
| Webhook | GitHub, GitLab, Azure DevOps pushes | GHCR `package` events |

It suits pre-rendered or hydrated manifests distributed as versioned, immutable artifacts.

## The ApplicationSet webhook

Polling every 3 or 30 minutes is slow for previews and new repositories. The ApplicationSet controller runs its own webhook server, separate from the API server's `/api/webhook` ([[12 - Reconciliation Timing and Webhooks]]): `startWebhookServer` in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` serves `/api/webhook` on `--webhook-addr` (`:7000`), exposed by the ClusterIP Service `argocd-applicationset-controller` port `webhook`. The docs: "An ApplicationSet specific Ingress resource needs to be created to expose this service to the webhook source."

```mermaid
sequenceDiagram
    participant G as GitHub, GitLab, Azure DevOps or GHCR
    participant H as appset controller :7000 /api/webhook
    participant Q as Payload queue (50,000)
    participant W as Workers (50)
    participant K as Kubernetes API
    participant R as Reconcile
    G->>H: POST event
    H->>H: pick parser by header, verify secret
    H->>Q: enqueue (503 if full)
    H-->>G: 200
    Q->>W: payload
    W->>W: list ApplicationSets from cache, match generators
    W->>K: merge patch application-set-refresh=true
    K-->>R: annotation added, reconcile
    R->>R: Git and OCI listings bypass the revision cache
    R->>K: remove annotation
```

### Receiving

`WebhookHandler.Handler` in `applicationset/webhook/webhook.go` picks a parser by request headers, in this order:

| Header | Parser | Events accepted |
|---|---|---|
| `X-GitHub-Event: package` | GHCR (`util/webhook/ghcr.go`) | `published` actions on `container` packages with a tag; anything else is acknowledged with 200 and skipped |
| `X-GitHub-Event` (any other value) | GitHub | `push`, `pull_request`, `ping` |
| `X-Gitlab-Event` | GitLab | Push, Tag, Merge Request and System Hook events |
| `X-Vss-Activityid` | Azure DevOps | `git.push`, `git.pullrequest.created`, `.updated`, `.merged` |
| none of these | | `400 Unknown webhook event` |

Bitbucket Cloud, Bitbucket Server and Gitea webhooks are not handled by the ApplicationSet webhook at v3.6.3. GitHub deliveries must use content type `application/json` (`Generators-Git.md`).

Authentication uses the same keys in `argocd-secret` as the API server: `webhook.github.secret` (HMAC signature check for GitHub and GHCR), `webhook.gitlab.secret` (token header), and `webhook.azuredevops.username` and `webhook.azuredevops.password` (basic auth). `NewWebhookHandler` reads them once at startup through the settings manager, so after changing them restart the controller, as the docs say. All are optional: without a secret, any request with the right header is accepted. The docs consider that acceptable because payloads are untrusted and "will only result in a refresh", while recommending a secret when the endpoint is public "to prevent a DDoS attack" (`Generators-Git.md`).

Responses: a parse or verification failure returns `400` with "Webhook processing failed: ..." (`405` if the method is not POST), including GHCR signature failures; the OCI generator docs say `401 Unauthorized` for GHCR, but this handler maps every parser error to 400 at v3.6.3. A recognised but skipped event returns `200`. Otherwise the payload goes onto an in-memory channel of 50,000 (`payloadQueueSize`); if it is full the response is `503` "Queue is full, discarding webhook payload". Successful enqueues return `200` before any matching happens, so a 200 does not mean anything was refreshed.

### Matching

`--webhook-parallelism-limit` workers (default 50, `applicationsetcontroller.webhook.parallelism.limit`) run `HandleEvent`. It derives up to three descriptions of the event and returns early if none applies:

- **Push** (GitHub, GitLab, Azure DevOps): the repository web URL, the pushed branch or tag name (`ParseRevision` strips `refs/heads/` or `refs/tags/`), and whether it was the default branch. Logs `Received push event repo: <url>, revision: <rev>, touchedHead: <bool>`. GitLab tag events parse but produce no push description, so they refresh nothing.
- **Pull request**: only for the actions in `githubAllowedPullRequestActions` (`opened`, `closed`, `synchronize`, `labeled`, `reopened`, `unlabeled`), `gitlabAllowedPullRequestActions` (`open`, `close`, `reopen`, `update`, `merge`) and `azuredevopsAllowedPullRequestActions` (the three event types above). Other actions, such as a GitHub title edit, are ignored.
- **Registry**: the GHCR repository URL, normalized, and the tag. Logs `Received registry webhook event repo: ..., tag: ...`.

It then lists every ApplicationSet from the controller's cache and checks each top-level generator:

| Generator | Refreshed when |
|---|---|
| Git | `repoURL` matches the web URL by the same case-insensitive regex as the API server's handler (`GetWebURLRegex`: optional scheme, user, `ssh.` or `altssh.` prefix, port and `.git`), and `revision` is `HEAD` or empty with the default branch touched, or equals the pushed branch or tag name. No path filtering: any push to that branch counts |
| Pull request, GitHub | `owner` and `repo` equal the payload's, case-insensitively, and the payload's API host matches `api` (default `https://api.github.com/`) |
| Pull request, GitLab | `project` equals the target project ID or, case-insensitively, its full path, and the host of `api` (default `https://gitlab.com/`) equals the payload's |
| Pull request, Azure DevOps | `project` and `repo` equal the payload's |
| OCI | Normalized `repoURL` equals the pushed repository, and `revision` equals the tag or is a semver constraint it satisfies (`CompareRevisions`) |
| Plugin | Always, for any push, pull request or registry event that passed the steps above |
| Matrix | Its first child matches any of the rules above (Plugin excluded), recursively for nested Matrix or Merge; otherwise the controller *generates the first child's parameters* and checks the second child after interpolating each parameter set into it |
| Merge | Any child matches the Git, pull request or OCI rule, recursively |
| SCM provider, Cluster, List, Cluster decision resource | Never |

A matching ApplicationSet gets a JSON merge patch setting `argocd.argoproj.io/application-set-refresh: "true"` (`refreshApplicationSet`) and the log line `refresh ApplicationSet <ns>/<name> from webhook`. That annotation triggers a reconcile ([[01 - ApplicationSet Controller Architecture]]), makes Git and OCI generators bypass the repo server's revision cache, and is removed at the end of the reconcile.

Two consequences follow from the table. The SCM provider generator is never webhook-driven: a new repository appears at the next poll (30 minutes by default) or on a manual refresh. And for a Matrix whose first child is not directly matched, each webhook makes the worker run that child's `GenerateParams`, which may be a repo server call or an SCM API listing, for every ApplicationSet of that shape, on every event.

> [!warning] Exposing port 7000
> The shipped NetworkPolicy `argocd-applicationset-controller-network-policy` admits ports 7000 and 8080 from any namespace. When you publish the webhook through an Ingress, expose only the `/api/webhook` path on port 7000, configure secrets for every provider you accept, and limit request size and rate at the Ingress; the handler itself has no rate limiting.

## Example

Two ApplicationSets for the `shop` organisation on GitHub Enterprise at `git.example.com`:

1. Preview environments for `shop/checkout` pull requests labelled `preview` by a maintainer, targeting `main`, pinned to the head commit, each in its own namespace, deleted when the pull request closes or loses the label.
2. One Application per repository in the organisation that has a `deploy/` directory on its default branch and is not named `*-archive`.

The controller is configured with an API allow-list and token strict mode, and the token Secret carries the `scm-creds` label.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: github-shop-token
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: scm-creds
type: Opaque
stringData:
  token: replace-with-a-fine-grained-read-only-token
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  applicationsetcontroller.allowed.scm.providers: "https://git.example.com/"
  applicationsetcontroller.enable.tokenref.strict.mode: "true"
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: checkout-previews
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - pullRequest:
        github:
          owner: shop
          repo: checkout
          api: https://git.example.com/
          tokenRef:
            secretName: github-shop-token
            key: token
          labels:
            - preview
        filters:
          - targetBranchMatch: '^main$'
        requeueAfterSeconds: 600
  template:
    metadata:
      name: 'checkout-pr-{{.number}}'
      labels:
        preview: "true"
      finalizers:
        - resources-finalizer.argocd.argoproj.io
    spec:
      project: previews
      source:
        repoURL: https://git.example.com/shop/checkout.git
        targetRevision: '{{.head_sha}}'
        path: deploy/preview
        kustomize:
          nameSuffix: '-pr{{.number}}'
      destination:
        name: staging
        namespace: 'checkout-pr-{{.number}}'
      syncPolicy:
        automated:
          prune: true
        syncOptions:
          - CreateNamespace=true
---
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: shop-repos
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - scmProvider:
        cloneProtocol: https
        github:
          organization: shop
          api: https://git.example.com/
          tokenRef:
            secretName: github-shop-token
            key: token
        filters:
          - repositoryMatch: '^[a-z0-9-]+$'
            pathsExist: [deploy]
            pathsDoNotExist: [.argocd-ignore]
  template:
    metadata:
      name: '{{.repository}}'
    spec:
      project: shop
      source:
        repoURL: '{{.url}}'
        targetRevision: '{{.branch}}'
        path: deploy
      destination:
        name: staging
        namespace: '{{.repository}}'
```

What happens, by the mechanisms above:

- **Allow-list and strict mode.** Both generators set `api: https://git.example.com/`, which equals the allow-list entry exactly; `https://git.example.com` without the slash would be rejected. The token Secret is in the ApplicationSets' namespace and carries `scm-creds`, so strict mode accepts it.
- **Previews.** A maintainer labels pull request 42 `preview`. GitHub sends a `pull_request` event with action `labeled`; the webhook matches owner, repo and API host and sets the refresh annotation; the reconcile lists pull requests with the label, applies the target-branch filter, and creates `checkout-pr-42` deploying commit `head_sha` into `checkout-pr-42` on `staging`. A new push (`synchronize`) changes `head_sha`, so the Application is patched and refreshed. Closing the pull request (`closed`) or removing the label (`unlabeled`) removes it from the list and the Application is deleted, its resources pruned through the finalizer. Without the webhook, each of these takes up to the 10-minute poll.
- **Repository discovery.** The filter is one entry, so its three conditions are ANDed as intended. Splitting `repositoryMatch` and `pathsExist` into two entries would also AND them (repository stage, then branch stage), contrary to the docs' "any can match". Each poll costs one repository listing plus, per repository, a branch lookup and two contents lookups. Webhooks never refresh this ApplicationSet; a new repository appears within 30 minutes or on a manual refresh.
- **Project scoping.** `previews` should allow only `staging` and namespaces matching `checkout-pr-*`, and exclude cluster-scoped and RBAC kinds, because pull request authors control `deploy/preview` ([[01 - AppProjects]]).

> [!info] Built from `docs/operator-manual/applicationset/Generators-Pull-Request.md`, `Generators-SCM-Provider.md`, `Appset-Any-Namespace.md` (allow-list and `scm-creds` strict mode), `Security.md` and `Generators-Git.md` (webhook) at v3.6.3, and the code paths in Under the hood. The ApplicationSets were validated against the CRD at v3.6.3 by this book's checker; behaviour is derived from the code, not from a captured run.

## Under the hood

SCM provider, in `applicationset/generators/scm_provider.go`:

1. `GenerateParams` checks `enableSCMProviders`, then `ScmProviderAllowed` with `CustomApiUrl()` (defined on `SCMProviderGenerator` in `pkg/apis/application/v1alpha1/applicationset_types.go`).
2. A `switch` builds the provider service: `githubProvider` (GitHub App through `GitHubApps.GetAuthSecret`, or `utils.GetSecretRef`, optionally wrapped by `services.NewGitHubMetricsClientFrom`), `scm_provider.NewGitlabProvider`, `NewGiteaProvider`, `NewBitbucketServerProvider*`, `NewAzureDevOpsProvider`, `NewBitBucketCloudProvider`, `NewAWSCodeCommitProvider`, each in `applicationset/services/scm_provider/`.
3. `scm_provider.ListRepos` with `compileFilters`, `getApplicableFilters`, `matchFilter` and `getBranches` (`utils.go`).
4. Parameters per repository-branch, then `appendTemplatedValues`.

Pull request, in `applicationset/generators/pull_request.go`:

1. `selectServiceProvider`: SCM switch and allow-list, credentials, then `pullrequest.New*Service` from `applicationset/services/pull_request/`.
2. `pullrequest.ListPullRequests` (`utils.go`): provider `List` (labels and state applied there), then the filter OR of ANDs.
3. `IsRepositoryNotFoundError` with `ContinueOnRepoNotFoundError`; parameters with `slug.Make` (`slug.MaxLength = 50`, `_` to `-`); `labels` only for Go templates.

Cluster decision resource: `DuckTypeGenerator.GenerateParams`, `buildClusterDecisions`, `findCluster`, `collectParams` in `applicationset/generators/duck_type.go`; `utils.ListClusters` in `applicationset/utils/clusterUtils.go`.

Plugin: `PluginGenerator.GenerateParams`, `getPluginFromGenerator`, `getConfigMap`, `getToken`, `generateParams` in `applicationset/generators/plugin.go`; `plugin.Service.List` and `ParseSecretKey` in `applicationset/services/plugin/`; HTTP client in `applicationset/services/internal/http/client.go`.

OCI: `OciGenerator` in `applicationset/generators/oci.go` over `generateRepoSourceParams` in `repo_path_utils.go`; `services.argoCDService.GetOciDirectories` and `GetOciFiles` in `applicationset/services/repo_service.go`.

Webhook, in `applicationset/webhook/webhook.go`: `NewWebhookHandler` (secrets, parsers, queue, `startWorkerPool`), `Handler`, `HandleEvent`, `getGitGeneratorInfo`, `getPRGeneratorInfo`, `getOciGeneratorInfo`, `shouldRefreshGitGenerator` with `gitGeneratorUsesURL` and `genRevisionHasChanged`, `shouldRefreshPRGenerator`, `shouldRefreshOciGenerator`, `shouldRefreshPluginGenerator`, `shouldRefreshMatrixGenerator`, `shouldRefreshMergeGenerator`, `refreshApplicationSet`. Shared helpers in `util/webhook/webhook.go` (`ParseRevision`, `GetWebURLRegex`, `GetAPIURLRegex`, `CompareRevisions`), `util/webhook/ghcr.go` and `util/webhook/registry.go` (`NormalizeOCI`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `scm providers are disabled` | `applicationsetcontroller.enable.scm.providers: "false"` | Enable, or stop using these generators |
| `scm provider "<url>" not allowed` | `api` differs from the allow-list entry (often a trailing slash) | Make them byte-identical |
| `is not a valid SCM creds secret` | Token strict mode on, Secret lacks `argocd.argoproj.io/secret-type: scm-creds` | Label the Secret |
| `error fetching secret <ns>/<name>` | `tokenRef` Secret not in the ApplicationSet's namespace | Create it there |
| SCM filters include fewer repositories than expected | Repository-type and branch-type entries are ANDed across stages | Put all conditions for one case in one entry |
| GitHub or GitLab rate limit errors, generation failing | Short `requeueAfterSeconds`, `allBranches`, many `pathsExist` checks, Matrix first children evaluated per webhook | Longer intervals, fewer path checks, a GitHub App, `--enable-github-api-metrics` to measure |
| Merged GitLab merge requests keep previews | `pullRequestState` empty means all states | Set `pullRequestState: opened` |
| Previews deleted when someone removes a label or retitles a pull request | They no longer pass the filters | Intended; choose filters and labels accordingly |
| All previews deleted when the repository was renamed | `continueOnRepoNotFoundError: true` turns 404 into an empty list | Leave it off unless deletion on 404 is what you want |
| New repositories take 30 minutes to appear | SCM provider generator is never webhook-refreshed | Lower `requeueAfterSeconds` within rate limits, or refresh manually |
| Cluster decision generator deletes everything | ConfigMap lacks `matchKey`, or resource status lacks the list: empty result without error | Fix the ConfigMap; check the decision resource's status |
| `failed to get dynamic resources` | No RBAC for the decision resource, or `kind` is not the plural resource name | Grant `list` to the controller ServiceAccount; use the plural |
| Plugin generator `API error with status code 401` | Token mismatch between Secret and plugin | Fix the token; restart not needed (read per call) |
| Plugin backend outage deletes Applications | Plugin returned an empty list instead of an error | Make the plugin fail loudly |
| Webhook returns 200 but nothing refreshes | No generator matched (wrong `revision`, `api` host, owner, an ignored action), or the generator type is never webhook-refreshed | Compare the `Received push event` log with the generator; check the matching table |
| Webhook returns 400 `Webhook processing failed` | Secret mismatch, or GitHub content type not `application/json` | Fix secret or content type; restart after changing secrets |
| Webhook configured but secrets changed have no effect | Secrets read once at startup | Restart the controller |

## Debugging

- **Generation errors:** `kubectl -n argocd get applicationset checkout-previews -o jsonpath='{.status.conditions}'`. Messages are prefixed by the generator, for example `failed to select pull request service provider: scm provider not allowed: ...` or `error listing repos: ...`.
- **Preview what would be generated:** `argocd appset generate previews.yaml` runs the generators in the API server with the same allow-list flags the API server is configured with, and with token strict mode always on (the API server passes `true` to `generators.NewSCMConfig`).
- **Webhook arrival:** controller log lines `Received push event repo: ...`, `Received registry webhook event repo: ...`, `refresh ApplicationSet <ns>/<name> from webhook`, `Webhook processing failed: ...`, `Queue is full, discarding webhook payload`, `... does not match ...` (a warning when a Git generator's `repoURL` does not match the pushed repository, debug level for API host mismatches), and at debug level `Ignoring unknown webhook event`.
- **Did the annotation land?** `kubectl -n argocd get applicationset checkout-previews -o jsonpath='{.metadata.annotations}'` immediately after a delivery; it disappears when the reconcile finishes.
- **GitHub API usage:** with `applicationsetcontroller.enable.github.api.metrics: "true"`, the controller exports `argocd_github_api_requests_total{method,endpoint,status,appset_namespace,appset_name}`, `argocd_github_api_request_duration_seconds`, `argocd_github_api_rate_limit_remaining`, `argocd_github_api_rate_limit_limit`, `argocd_github_api_rate_limit_reset_seconds` and `argocd_github_api_rate_limit_used` (`applicationset/services/github_metrics.go`). Alert on `rate_limit_remaining` approaching zero.
- **Cluster decision resource:** controller logs `Number of decisions found: N`, `matched cluster in ArgoCD`, `unmatched cluster in ArgoCD`, `matchKey not found in ...`, `clusterDecisionResource: ..., has no status`.
- **Plugin:** call the plugin yourself with the same body: `curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"applicationSetName":"x","input":{"parameters":{}}}' http://myplugin.plugin-ns.svc.cluster.local./api/v1/getparams.execute`.

## When to use which generator

| You want | Use | Instead of |
|---|---|---|
| One Application per repository in an organisation | SCM provider, with a single combined filter entry and a long interval | A Git generator per repository |
| A preview environment per pull request | Pull request generator with maintainer-only labels, `head_sha`, finalizer, narrow project, webhook | CI pipelines creating Applications through the API |
| Placement decided by another controller | Cluster decision resource | Copying decisions into Git |
| Data that only an internal service has | Plugin generator, failing loudly on backend errors | Abusing a Git file generator fed by a cron job |
| Directories or files of an OCI artifact | OCI generator | Unpacking artifacts into Git |
| Repositories and their directories together | Matrix of SCM provider and Git ([[04 - Matrix, Merge and Post Selectors]]) | Many hand-written ApplicationSets |
| Previews on providers the webhook does not support (Bitbucket, Gitea) | Pull request generator with a shorter poll | Expecting webhooks to work |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Generators-SCM-Provider.md` at v3.6.3 (providers, filters, parameters, AWS CodeCommit Alpha heading)
- `argo-cd` `docs/operator-manual/applicationset/Generators-Pull-Request.md` at v3.6.3 (providers, labels, `pullRequestState`, filters, parameters, lifecycle, webhook)
- `argo-cd` `docs/operator-manual/applicationset/Generators-Cluster-Decision-Resource.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Plugin.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-OCI.md` at v3.6.3 (authentication, webhook, known limitations)
- `argo-cd` `docs/operator-manual/applicationset/Generators-Git.md` at v3.6.3 ("Webhook Configuration")
- `argo-cd` `docs/operator-manual/applicationset/Security.md` and `Appset-Any-Namespace.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `applicationset/generators/scm_provider.go`, `scm_utils.go`, `pull_request.go`, `duck_type.go`, `plugin.go`, `oci.go`, `repo_path_utils.go`, `value_interpolation.go` at v3.6.3
- `argo-cd` `applicationset/services/scm_provider/` (`utils.go`, `types.go`, provider files) at v3.6.3
- `argo-cd` `applicationset/services/pull_request/` (`utils.go`, `interface.go`, `errors.go`, `github.go`, `gitlab.go`, `gitea.go`) at v3.6.3
- `argo-cd` `applicationset/services/plugin/plugin_service.go`, `plugin/utils.go`, `internal/http/client.go`, `internal/http/client_options.go`, `github_metrics.go`, `repo_service.go` at v3.6.3
- `argo-cd` `applicationset/utils/kubernetes.go` (`GetSecretRef`, `GetConfigMapData`) and `util/github_app/repos.go` at v3.6.3
- `argo-cd` `applicationset/webhook/webhook.go` at v3.6.3
- `argo-cd` `util/webhook/webhook.go`, `util/webhook/ghcr.go`, `util/webhook/registry.go` at v3.6.3
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` at v3.6.3 (SCM flags, `startWebhookServer`)
- `argo-cd` `server/applicationset/applicationset.go` at v3.6.3 (`generateApplicationSetApps`)
- `argo-cd` `manifests/base/applicationset-controller/` at v3.6.3 (Role, Service, NetworkPolicy)
- `argo-cd` `common/common.go` at v3.6.3 (`LabelValueSecretTypeSCMCreds`, `AnnotationApplicationSetRefresh`)
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` at v3.6.3

## Key takeaways

- SCM provider and pull request generators call provider APIs with credentials read from the ApplicationSet's namespace (GitHub App credentials from the Argo CD namespace); restrict them with the API allow-list, token strict mode, or disable them.
- SCM provider filters: conditions in one entry are ANDed; entries of the same kind are ORed; repository-stage and branch-stage entries are ANDed with each other, contrary to the docs' summary.
- Pull request generator: one repository, provider-side labels and (GitLab) state, regex filters as an OR of ANDs; Applications appear and disappear with pull requests; use `head_sha` and slugs; GitLab's default state is all.
- Cluster decision resource reads a status list from any resource through a ConfigMap description and needs extra RBAC; plugin calls `POST /api/v1/getparams.execute` with a bearer token; OCI reuses the Git generator's logic without source integrity.
- An empty result deletes: `continueOnRepoNotFoundError`, a cluster decision ConfigMap without `matchKey`, or a plugin returning `[]` all remove Applications without an error.
- The ApplicationSet webhook (port 7000) supports GitHub, GitLab, Azure DevOps and GHCR, reads secrets at startup, and refreshes Git, pull request, OCI, plugin and some Matrix and Merge generators by setting the refresh annotation; SCM provider, Cluster, List and cluster decision generators are never webhook-refreshed.

## Common misconceptions

- **"A `tokenRef` can only read the token I meant."** It reads any key of any Secret in the ApplicationSet's namespace and sends it to the generator's `api`.
- **"The allow-list matches by host."** It is an exact string comparison of the `api` URL.
- **"SCM filters are always ORed."** Only within the repository stage or within the branch stage.
- **"The pull request generator only sees open pull requests."** GitLab without `pullRequestState` sees all states.
- **"Webhooks make every ApplicationSet instant."** SCM provider, Cluster decision resource, List and Cluster generators are not refreshed by the ApplicationSet webhook.
- **"Webhook 200 means it worked."** The handler answers 200 on enqueue, before matching.
- **"The OCI generator verifies signatures like Git."** It does not support source integrity at v3.6.3.

## Self-check questions

1. An ApplicationSet in namespace `team-a` uses `tokenRef: {secretName: gh, key: token}` and `api: https://evil.example.net/`. What does the controller do with no allow-list, and with `allowed.scm.providers: https://git.example.com/`?
2. Filters `[{repositoryMatch: ^web-}, {branchMatch: ^release-}]` with `allBranches: true`. Which repository-branch pairs are generated?
3. A GitLab pull request generator has no `pullRequestState`. What happens to the preview of a merged merge request?
4. Why should a preview template use `head_sha` rather than `branch` for `targetRevision`?
5. A cluster decision resource's ConfigMap is edited and `matchKey` is accidentally removed. What happens to the generated Applications, and why is this worse than deleting the ConfigMap?
6. A GitHub push to `main` arrives at the ApplicationSet webhook. Which of these ApplicationSets are refreshed: a Git generator on `revision: HEAD` for that repository, an SCM provider generator for its organisation, a plugin generator, a Matrix of a Cluster generator and that Git generator?
7. Why might a Matrix ApplicationSet make the webhook worker call the GitHub API on every event?

> [!success]- Answers
> 1. With no allow-list the controller reads key `token` from Secret `gh` in `team-a` and sends it as a bearer token to `https://evil.example.net/`. With the allow-list, `ScmProviderAllowed` rejects the URL ("not allowed") before reading the Secret, and generation fails.
> 2. The first entry is a repository filter, the second a branch filter, so they are ANDed: only `release-*` branches of `web-*` repositories.
> 3. It stays: without `pullRequestState`, merged merge requests are still listed and still generate the Application. Set `pullRequestState: opened`.
> 4. `head_sha` pins the exact listed commit, makes every push change the Application spec (triggering a refresh), and avoids branch names with `/` or uppercase in places they do not belong. `branch` would leave the commit to branch resolution and the revision cache.
> 5. The generator returns zero parameter sets without an error, so every Application it generated is deleted under the default policy. A missing ConfigMap is an error ("error reading configMapRef"), which stops the reconcile before any write.
> 6. The Git generator ApplicationSet (default branch touched, URL matches); the plugin ApplicationSet (any recognised event); the Matrix ApplicationSet, because its second child is that Git generator, checked after generating the Cluster generator's parameters (or directly if there are none). Not the SCM provider ApplicationSet.
> 7. If the Matrix's first child is an SCM provider or pull request generator that is not itself matched, `shouldRefreshMatrixGenerator` calls its `GenerateParams` to interpolate the second child, which lists repositories or pull requests through the API.

## Exercises

1. Read `compileFilters` and `ListRepos` in `applicationset/services/scm_provider/utils.go`. Write a filter list that the docs' description and the code would evaluate differently, and one that they evaluate the same.
2. Design a preview-environment setup for a public GitHub repository that accepts pull requests from forks: labels, AppProject, namespaces, quotas, webhook, and what an attacker can still do. Compare with [[06 - Threat Model - ApplicationSets with SCM Generators]].
3. Write a minimal plugin service (any language) that implements `POST /api/v1/getparams.execute`, validates the bearer token, and returns an error status when its backend is unreachable. Explain why the error status matters.
4. Read `shouldRefreshMatrixGenerator` and draw the decision tree for a Matrix of Git and pull request generators, in both orders. Which order makes webhooks cheaper?
5. Estimate the API calls per poll for an SCM provider generator over 400 repositories with `allBranches: true`, an average of 6 branches, and one `pathsExist` entry. Then redesign it to stay within 5,000 requests per hour at a 10-minute interval.

## What changed in your mental model?

Before: SCM and pull request generators "discover repos and PRs", and the webhook "makes it instant". After: these generators are API clients that read credentials by reference from the ApplicationSet's namespace and send them to a configurable URL, so the allow-list, strict mode and who can write ApplicationSets are part of their design. Their filters have a two-stage semantics the docs gloss over. Other generators extend the same contract to arbitrary resources, HTTP services and OCI artifacts, each with its own way of returning an empty list that deletes. And the webhook is a matcher that sets an annotation for a specific subset of generator types, answering 200 before it has decided anything.

## Can you explain this to a teammate?

A teammate wants every pull request in a public repository to get a preview environment, wired through the ApplicationSet webhook. In two minutes, explain what the pull request generator lists, what triggers creation and deletion, why `head_sha` and a maintainer label matter, which project restrictions are essential, and which secrets the webhook needs.

## Red-team this design

> A platform team enables ApplicationSets in tenant namespaces with `allowed.scm.providers` set to `https://api.github.com/`. Tenants write their own pull request ApplicationSets with `tokenRef` pointing at Secrets in their namespaces. The preview template uses `project: '{{.values.project}}'` with `values.project: previews`, `targetRevision: '{{.branch}}'` and namespace `'{{.branch}}'`. There are no labels in the generator; filters are `[{titleMatch: '^\[preview\]'}]`. The webhook is exposed publicly without a secret, and the plugin generator that lists tenants returns `[]` when its database is down.

What can go wrong?

> [!success]- Discussion
> - **Templated project through `values`:** a tenant controls the ApplicationSet, so they control `values.project` and can name any project. Fix `project` literally and enforce it ([[08 - ApplicationSet Security]]).
> - **No label gate, title filter only:** anyone who can open a pull request, including from a fork on a public repository, gets a deployment by putting `[preview]` in the title. Use labels only maintainers can apply.
> - **`targetRevision: '{{.branch}}'` and namespace from the branch:** branch names may contain `/` and uppercase, producing invalid namespaces; the branch is resolved through the revision cache rather than the listed commit. Use `head_sha` and `number` or `branch_slug`.
> - **Allow-list of the public API only:** it stops URLs elsewhere, but tenants can still point `tokenRef` at any Secret in their namespace; turn on token strict mode so only `scm-creds` Secrets are usable.
> - **Public webhook without a secret:** anyone can trigger refreshes of every matching ApplicationSet, and Matrix shapes amplify each event into API calls. Configure `webhook.github.secret`, restart the controller, and rate-limit at the Ingress.
> - **Plugin returning `[]` on failure:** a database outage deletes every tenant's Applications. Return an error status so generation fails and nothing changes.

## Common interview and system-design question

*"Design ephemeral preview environments per pull request with Argo CD."* A strong answer uses an ApplicationSet with the pull request generator (provider, repository, label filter set only by maintainers, target-branch filter), a template that pins `targetRevision` to `head_sha`, names and namespaces from `number` or `branch_slug`, the resources finalizer and automated sync with prune, a dedicated AppProject restricting destinations, namespaces and resource kinds, quotas on the preview cluster, and the ApplicationSet webhook with a secret for instant creation and teardown, with polling as fallback. It explains that previews are deleted when the pull request no longer matches, warns about GitLab's default all-states listing and `continueOnRepoNotFoundError`, and treats pull request content as untrusted. Strong candidates mention the API allow-list, token strict mode, rate limits and GitHub API metrics.

## What to build next

Configure a pull request generator with a label filter against one of your repositories, preview it with `argocd appset generate`, then expose the ApplicationSet webhook with a secret and watch the refresh annotation appear and disappear when you label and unlabel a pull request. Next, combine generators: [[04 - Matrix, Merge and Post Selectors]].

**Next:** [[04 - Matrix, Merge and Post Selectors]]
