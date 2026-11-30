#argocd #repo-server #secrets #multi-tenancy

# Private repositories and credential templates

> [!abstract] What you will learn
> - Where Argo CD stores repository connections and credentials at v3.6.3: labelled Secrets of four types (`repository`, `repo-creds`, `repository-write`, `repo-write-creds`) in the Argo CD namespace.
> - The exact algorithm that picks the credentials for a source: repository Secret by normalised URL and project, then the longest matching credential template, and which fields a template copies.
> - Why template matching is a plain string prefix, and how that can hand a credential to a repository you did not intend.
> - The credential types (HTTPS, SSH, GitHub App, Google Cloud, Azure) and the order Argo CD tries them in.
> - How the repo server uses credentials without putting secrets in `git`'s environment: the askpass socket, temporary key files and in-memory token caches.
> - How server trust works: `argocd-tls-certs-cm`, `argocd-ssh-known-hosts-cm` and the `insecure` flags.
> - Project-scoped repositories, who may create what, and the published advisories that show where credentials have leaked before.

## The problem

Almost every real Argo CD instance reads from private repositories: Git servers, Helm repositories and OCI registries that require authentication. Argo CD needs a credential for each, and needs to hand the right one to the repo server for every manifest generation. Three pressures pull against each other. Operators do not want to register two hundred repositories one by one. Security wants each credential to reach only the repositories it is meant for, and to be readable by as few components and people as possible. Tenants want to add their own repositories without asking an admin.

Argo CD answers with repository Secrets, credential templates that apply to every repository under a URL prefix, and project-scoped repositories. This chapter explains how those three combine, where the matching rules are sharper than they look, and how credentials travel from the Secret to the `git` process. The repo server's internals are in [[04 - The Repo Server]]; Helm- and OCI-specific behaviour is in [[04 - Helm in Argo CD]] and [[05 - OCI Sources]]; write credentials for the source hydrator are introduced here and used in [[09 - The Source Hydrator]].

## Where repository configuration lives

All repository configuration is in Kubernetes Secrets in the Argo CD namespace, recognised by the label `argocd.argoproj.io/secret-type` (`common/common.go`). `util/db/secrets.go` `listSecretsByType` reads them from the settings manager's informer with a label selector, so a Secret without the label, or in another namespace, does not exist for Argo CD.

| Label value | Meaning | Used by |
|---|---|---|
| `repository` | One repository: URL, settings and optionally credentials | Reading sources (controller, API server, ApplicationSet controller, repo server via requests) |
| `repo-creds` | A credential template for every repository whose URL starts with its `url` | Same as above, when the repository has no credentials of its own |
| `repository-write` | One repository the source hydrator may push to | Commit server, through the hydrator |
| `repo-write-creds` | A write credential template | Same, when the write repository has no credentials |

Other Secret types (`cluster` for destination clusters, `scm-creds` for ApplicationSet SCM tokens) follow the same pattern but are covered in [[01 - Cluster Management and Credentials]] and [[08 - ApplicationSet Security]].

Before Secrets, repositories lived in `argocd-cm` under `repositories`, `repository.credentials` and `helm.repositories`. That was deprecated in v2.1 and removed in v3.0 (`docs/operator-manual/upgrading/2.14-3.0.md`). If you upgrade an old instance, those keys are silently ignored.

### The keys

`secretToRepository` and `secretToRepoCred` in `util/db/repository_secrets.go` define what is read. The main keys:

| Key | Repository | Template | Meaning |
|---|---|---|---|
| `url` | yes | yes | Repository URL, or the template's URL prefix |
| `type` | yes | yes | `git` (default), `helm` or `oci` |
| `name` | yes | no | Display name, and the Helm repository name |
| `project` | yes | no | Makes the repository project-scoped |
| `username`, `password` | yes | yes | HTTPS basic authentication, or a token as the password |
| `bearerToken` | yes | yes | HTTPS bearer token |
| `forceHttpBasicAuth` | yes | yes | Send basic auth without negotiation |
| `sshPrivateKey` | yes | yes | SSH key |
| `tlsClientCertData`, `tlsClientCertKey` | yes | yes | TLS client certificate and key, PEM |
| `githubAppID`, `githubAppInstallationID`, `githubAppPrivateKey`, `githubAppEnterpriseBaseUrl` | yes | yes | GitHub App |
| `gcpServiceAccountKey` | yes | yes | Google Cloud Source Repositories |
| `useAzureWorkloadIdentity` | yes | yes | Azure workload identity |
| `azureServicePrincipalClientId`, `azureServicePrincipalClientSecret`, `azureServicePrincipalTenantId`, `azureActiveDirectoryEndpoint` | yes | yes | Azure DevOps service principal |
| `proxy`, `noProxy` | yes | yes | Per-repository proxy |
| `enableOCI`, `insecureOCIForceHttp` | yes | yes | Helm OCI and plain-HTTP OCI |
| `insecure`, `insecureIgnoreHostKey` | yes | no | Skip TLS verification or SSH host key checking |
| `enableLfs`, `depth`, `webhookManifestCacheWarmDisabled` | yes | no | Git LFS, shallow clone depth, webhook cache warming |

Boolean and integer keys are parsed strictly (`boolOrFalse`, `intOrZero`). A repository Secret with `insecure: "yes"` fails to parse; `ListRepositories` then shows the repository with connection status Failed and the message `Configuration error - please check the server logs`, and logs `Error while parsing repository secret '<name>': ...`.

## How Argo CD picks the credentials for a source

Every component that needs a repository calls `db.GetRepository(ctx, repoURL, project)` in `util/db/repository.go`. The controller does it in `controller/state.go` (`evaluateRevisionChanges`, `GetRepoObjs`) with the Application's project name, and sends the result, credentials included, in the gRPC request to the repo server. The repo server stores nothing.

```mermaid
flowchart TD
    A["GetRepository(url, project)"] --> B["list Secrets labelled repository"]
    B --> C{"a Secret with the same normalised URL and project == this project?"}
    C -->|"yes"| R["use it"]
    C -->|"no"| D{"a Secret with the same URL and no project?"}
    D -->|"yes"| R
    D -->|"no"| E["bare Repository with only the URL"]
    R --> F{"HasCredentials?"}
    E --> F
    F -->|"yes"| G["done, own credentials"]
    F -->|"no"| H["list Secrets labelled repo-creds"]
    H --> I{"any template url is a string prefix of the normalised repo URL?"}
    I -->|"no"| J["done, anonymous access"]
    I -->|"yes"| K["take the longest prefix, CopyCredentialsFrom, InheritedCreds = true"]
```

### Step 1: the repository Secret

`secretsRepositoryBackend.getRepositorySecret` walks all `repository` Secrets and keeps those for which `git.SameURL` is true. `SameURL` compares URLs after `NormalizeGitURL` (`util/git/git.go`): lower-cased, trimmed, `.git` suffix removed, scp-style `git@host:org/repo` rewritten to `host/org/repo`, and the `ssh://` scheme stripped. So `https://git.example.com/Shop/Deploy.git` and `https://git.example.com/shop/deploy` are the same repository, but `git@git.example.com:shop/deploy.git` (normalised to `git@git.example.com/shop/deploy`) is a different one from the HTTPS URL.

Among same-URL Secrets, one whose `project` equals the requested project wins immediately. Otherwise a Secret with an empty `project` is used as a fallback. If there are several candidates, Argo CD logs `Found multiple credentials for repoURL: <url>` and uses one; which one depends on informer order, so do not rely on it. If nothing matches, `getRepository` returns `&Repository{Repo: repoURL}`: the repository does not have to be registered at all to be used.

### Step 2: the credential template

`enrichCredsToRepo` runs only if `Repository.HasCredentials()` is false. `HasCredentials` (`pkg/apis/application/v1alpha1/repository_types.go`) is true when any of `username`, `password`, `bearerToken`, `sshPrivateKey`, `tlsClientCertData` or `githubAppPrivateKey` is set, or `useAzureWorkloadIdentity` is true, or `azureServicePrincipalClientSecret` is set. Two consequences:

- A repository Secret that carries only a TLS client certificate counts as having credentials and gets no username or password from a template.
- A repository Secret that carries only `gcpServiceAccountKey` counts as having no credentials, so a matching template fills in its empty fields as well.

`getRepositoryCredentialIndex` then normalises the repository URL and every template URL with `NormalizeGitURL`, keeps templates whose URL is a prefix of the repository URL (`strings.HasPrefix`), and picks the longest. Two templates with the same length log `Found multiple credentials for repoURL`. The template's `type` is not considered when matching: a `type: helm` template with a Git-hosting prefix also applies to Git repositories under that prefix.

> [!danger] The prefix is a string prefix, not a path prefix
> A template with `url: https://git.example.com/shop` also matches `https://git.example.com/shop-legacy/app` and `https://git.example.com/shopping-cart/app`, because `strings.HasPrefix` compares characters, not path segments. If those repositories belong to someone else, they now receive the shop team's credential, and anyone who can point an Application at them can make Argo CD use it. End template URLs with a slash (`https://git.example.com/shop/`): normalisation keeps a trailing slash, so the template then matches only repositories under that path.

`CopyCredentialsFrom` merges the template into the repository. It is not a simple copy:

| Fields | Rule |
|---|---|
| `username`, `password`, `bearerToken`, `sshPrivateKey`, TLS client certificate and key, GitHub App fields, `gcpServiceAccountKey`, Azure service principal fields | Copied only where the repository's field is empty |
| `proxy`, `noProxy`, `type` | Copied only where the repository's field is empty |
| `enableOCI`, `insecureOCIForceHttp`, `forceHttpBasicAuth`, `useAzureWorkloadIdentity` | Always overwritten with the template's value |
| `insecure`, `insecureIgnoreHostKey`, `enableLfs`, `depth` | Not on templates; stay as the repository sets them |

The repository is then marked `InheritedCreds: true`, which the UI and `argocd repo list` show.

Write repositories use the same code with the `repository-write` and `repo-write-creds` types (`GetWriteRepository`, `enrichWriteCredsToRepo`). Read templates never apply to write repositories, and the reverse.

## Credential types

When the repo server builds a Git client, `Repository.GetGitCreds` turns the repository into one credential object, trying in this order and taking the first that applies:

1. `password` or `bearerToken` set: **HTTPS** (`git.NewHTTPSCreds`), with the TLS client certificate if present.
2. `sshPrivateKey` set: **SSH** (`git.NewSSHCreds`).
3. `githubAppPrivateKey` and `githubAppID` set: **GitHub App** (`git.NewGitHubAppCreds`).
4. `gcpServiceAccountKey` set: **Google Cloud** (`git.NewGoogleCloudCreds`).
5. `useAzureWorkloadIdentity`: **Azure workload identity**.
6. All three Azure service principal fields set: **Azure service principal**.
7. Otherwise: no credentials (`git.NopCreds`).

So a repository with both a password and an SSH key uses the password, and a template cannot "upgrade" a repository from SSH to GitHub App because its key is only copied into empty fields and SSH comes first.

Helm and OCI sources do not use `GetGitCreds`. `GetHelmCreds` passes `username`, `password`, the CA path and the client certificate to Helm (or Azure workload identity), and `GetOCICreds` does the same for OCI, with `insecureOCIForceHttp`. Helm charts that pull dependencies from other Helm repositories need those repositories' credentials too; the controller sends every Helm repository and every `type: helm` template whose URL the project's `sourceRepos` permits (`util/argo/argo.go`, `GetPermittedRepos`, `GetPermittedReposCredentials`) in the request.

Some practical notes from `docs/user-guide/private-repositories.md` at v3.6.3:

- **Access tokens.** Use any non-empty username and the token as the password; some providers need the account name, and Bitbucket Cloud and Data Center need `x-token-auth`. If `username` is empty, Argo CD's own code fills in `x-access-token` for GitHub-style tokens (`githubAccessTokenUsername` in `util/git/creds.go`).
- **GitHub Apps.** The App needs at least read-only `Contents`. `githubAppInstallationID` is optional: if it is missing, `getInstallationTransport` extracts the organisation from the repository URL and discovers the installation (`DiscoverGitHubAppInstallationID`), caching the result for 60 minutes. The installation transport, which refreshes its own short-lived token, is cached for 60 minutes; the `Set` call passes a fixed 60 minutes, so `ARGOCD_GITHUB_APP_CREDS_EXPIRATION_DURATION` (read in `init` as the cache default) does not change that entry's lifetime at v3.6.3.
- **TLS client certificates.** PEM only, and the key must not be password-protected.
- **SSH URLs with a port** must use the `ssh://` form; the scp form treats the port as part of the path.
- **Redirects.** Argo CD does not follow HTTP 301 redirects to the `.git` URL, so GitLab-style servers need the `.git` suffix in `url`.

## How the repo server uses credentials

The repo server talks to Git in two ways. Listing references (`ls-remote`, to resolve a branch to a commit) uses the go-git library in-process: `newAuth` in `util/git/client.go` builds a go-git auth method directly from the credential object (basic auth with `x-access-token` as the default username, a bearer token, an SSH signer with Argo CD's known hosts, or a fresh GitHub App, Google or Azure token). Fetching and checking out run the `git` binary through `runCredentialedCmd`, which calls `creds.Environ()` and adds the result to the command's environment.

```mermaid
sequenceDiagram
    participant RS as "repo-server (Go)"
    participant AP as "askpass server (Unix socket)"
    participant G as "git fetch"
    participant H as "argocd-git-ask-pass"
    participant S as "Git server"
    RS->>AP: "Add(username, password) returns nonce"
    RS->>G: "exec with GIT_ASKPASS=argocd, ARGOCD_GIT_ASKPASS_NONCE=nonce"
    G->>S: "HTTPS request"
    S-->>G: "401, credentials required"
    G->>H: "run askpass helper: Username for ...?"
    H->>AP: "GetCredentials(nonce)"
    AP-->>H: "username, password"
    H-->>G: "prints username, then password on the next call"
    G->>S: "authenticated request"
    G-->>RS: "exit"
    RS->>AP: "Remove(nonce)"
```

- **HTTPS and GitHub App.** `HTTPSCreds.Environ` and `GitHubAppCreds.Environ` never put the password or token in the environment by default. They register it with the askpass server (`util/askpass/server.go`) under a random UUID and set `GIT_ASKPASS=argocd`, `ARGOCD_BINARY_NAME=argocd-git-ask-pass`, `ARGOCD_GIT_ASKPASS_NONCE`, `GIT_TERMINAL_PROMPT=0` and `ARGOCD_ASK_PASS_SOCK`. The comment on the askpass server explains why: an old Kustomize bug let users dump the process environment into manifests, so the environment now carries only a short-lived nonce that is "deleted from the server before the user even sees the manifests". The default socket is `/tmp/reposerver-ask-pass.sock`. The exceptions are a bearer token and a password with `forceHttpBasicAuth`: the full `Authorization` header goes into `ARGOCD_GIT_BEARER_AUTH_HEADER` or `ARGOCD_GIT_AUTH_HEADER` and is passed to `git` with `--config-env http.extraHeader=...`. Azure tokens use the bearer header the same way.
- **SSH.** `SSHCreds.Environ` writes the private key to a temporary file in `/dev/shm` when it exists (memory-backed, `gitops-engine/pkg/utils/io`, `TempDir`), and sets `GIT_SSH_COMMAND` to `ssh -i <file>` with `-o StrictHostKeyChecking=yes -o UserKnownHostsFile=/app/config/ssh/ssh_known_hosts`, or `StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null` when the repository is insecure. The file is removed when the command finishes.
- **TLS client certificates** are written to temporary files and passed as `GIT_SSL_CERT` and `GIT_SSL_KEY`.
- **Kustomize remote bases and plugins.** The same credential object is passed to Kustomize builds that fetch remote bases, and, only if a plugin opts in with `provideGitCreds`, to a config management plugin ([[07 - Config Management Plugins]]).

When `git` needs credentials and none were configured, it fails with "terminal prompts disabled". `humanizeAuthPromptError` turns that into `failed to authenticate to git repository "<url>": no credentials matched this URL: ...`.

## Server trust: certificates, known hosts and insecure mode

Credentials prove who Argo CD is. Server trust proves who the Git server is, and it is configured per host, not per repository.

- **TLS.** `argocd-tls-certs-cm` holds PEM certificates keyed by host name. The repo-server Deployment mounts it at `/app/config/tls` (override with `ARGOCD_TLS_DATA_PATH`). `getCAPath` looks up a bundle for the repository's host with `cert.GetCertBundlePathForRepository`; if none exists, the system trust store is used.
- **SSH.** `argocd-ssh-known-hosts-cm` is mounted at `/app/config/ssh`, and the file `ssh_known_hosts` is used for every SSH connection (override the directory with `ARGOCD_SSH_DATA_PATH`). Unlike TLS, there is no fallback: an SSH host must be listed, or the connection fails. The default ConfigMap ships entries for common public hosts.
- **Insecure.** `insecure: "true"` on a repository Secret sets `GIT_SSL_NO_VERIFY=true` for HTTPS and disables strict host key checking for SSH (`IsInsecure` also covers `insecureIgnoreHostKey` and `insecureOCIForceHttp`). The repo server logs a warning about it on every SSH use. The upstream docs say to use it "only for non-production setups", because a machine in the middle can then serve its own commits.

Certificates and known hosts are managed with `argocd cert add-tls`, `argocd cert add-ssh` and `argocd cert list`, or declaratively by editing the two ConfigMaps. Changes can take a couple of minutes to reach the pod, because they arrive through ConfigMap volume updates.

## Proxies

A repository or template can set `proxy` and `noProxy`. HTTPS repositories use the proxy as an HTTP proxy. For SSH repositories, `SSHCreds.Environ` adds a `ProxyCommand` that runs `connect-proxy -5` through a temporary wrapper script, after `validateProxyURL` has checked the URL. That wrapper exists because of GHSA-j6cw-g6p4-7hch (CVE-2026-55797, published 2026-10-07, high): before the fix, the proxy host and port were placed into a shell command, so a host containing shell metacharacters ran commands in the repo server. The advisory notes that anyone who can create or update a repository or a credential template can set the proxy, and that "A credential template applies its proxy to every matching SSH repository that does not have its own credentials." Patched in v3.6.0-rc2, v3.5.4, v3.4.10 and v3.3.15. Without `proxy`, Argo CD falls back to the standard proxy environment variables of the repo server.

## Project-scoped repositories

A repository Secret with a `project` key is project-scoped. Three things change.

- **Lookup.** `getRepositorySecret` prefers the Secret whose `project` matches the Application's project, and falls back to an unscoped one. A project-scoped Secret is never used for Applications in other projects. The docs add that an ApplicationSet with a templated `project` can only use unscoped repositories.
- **Permission to deploy.** `GetAppProjectByName` in `util/argo/argo.go` appends the URL of every repository scoped to a project to that project's `sourceRepos` in memory. A project-scoped repository is automatically an allowed source for its project.
- **Permission to manage.** The API server checks `repositories` RBAC (role-based access control) with the object `<project>/<url>` for scoped repositories and `<url>` for unscoped ones (`server/repository/repository.go`, `createRBACObject`). That is what enables self-service: `p, proj:shop:admin, repositories, create, shop/*, allow` lets the shop project's admins add repositories to their project only ([[02 - The RBAC Model and Policy Language]]).

Credential templates have no `project` key. They are global, and the repository credential API checks `repositories` RBAC with the template URL as the object (`server/repocreds/repocreds.go`). Anyone who can create a template for a prefix supplies credentials to every repository under it, in every project. Note also that the API server's `CreateRepository` skips its own connection test for project-scoped repositories ("not supported for project scoped repositories"). The CLI's `argocd repo add` calls `ValidateAccess` first, which does test, so the CLI catches a bad credential; a create call from another client, or a declarative Secret, is not tested, and a bad credential surfaces only when an Application first uses it.

> [!warning] Templates cross project boundaries
> A project-scoped repository with no credentials of its own still inherits from a matching global template. If Ravi's template for `https://git.example.com/` has read access to every repository on the server, then any project whose `sourceRepos` allows a repository on that server can render it, including repositories meant for other teams. The project's `sourceRepos` is the only boundary. Keep templates narrow and per team, and make `sourceRepos` explicit ([[01 - AppProjects]]).

## What can see the credentials

| Who | What they can see |
|---|---|
| Anyone with `get` on Secrets in the Argo CD namespace | Everything. This is the real boundary; keep it to the Argo CD service accounts and cluster admins |
| Argo CD API users with `repositories, get` | Repository metadata only. The API returns `Repository.Sanitized()`, which keeps the username, proxy and flags but drops passwords, tokens, keys and the GitHub App private key |
| The controller, API server and ApplicationSet controller | Full credentials, through the Secrets informer |
| The repo server | Full credentials, but only those sent in each request, for the duration of the call |
| A config management plugin | HTTPS credentials of the source repository, only with `provideGitCreds: true` |
| The Git server administrators | That a given credential fetched a given repository |

Published advisories show where this has gone wrong before; each is fixed at v3.6.3, and each is a reason to scope credentials tightly:

- GHSA-mfgm-4p7x-3ccr (published 2026-11-24, high): a create request with `upsert` overwrote an existing repository or write repository, including its credentials and proxy, while checking only `repositories, create`. Fixed in v3.6.3, v3.5.9 and v3.4.15; upsert now goes through the update handler and needs `repositories, update`.
- GHSA-q4f6-wc8m-r246 (published 2026-11-24, medium): with `webhook.bitbucket.uuid` set, a forged Bitbucket Cloud webhook could make Argo CD send the stored credentials of a repository named in the payload to an API host taken from the payload. Fixed in v3.6.3, v3.5.9 and v3.4.15.
- GHSA-786q-9hcg-v9ff (CVE-2025-55190, published 2025-09-04, critical): tokens with project `get` permission could read repository usernames and passwords through `/api/v1/projects/{project}/detailed`. Fixed in v3.1.2, v3.0.14, v2.14.16 and v2.13.9.
- GHSA-mv6w-j4xc-qpfw (CVE-2023-25163, published 2023-02-08, medium): repository credentials leaked into user-facing error messages and logs in v2.6.0. Its mitigation advice is still the right default: "make sure that your repo credentials have only least necessary privileges", without push access and without access to more repositories than Argo CD needs.

## Example

Ravi runs Argo CD for the shop and payments teams on `git.example.com`, a GitHub Enterprise server. He wants one GitHub App installation per team, the payments repositories readable only by the payments project, and a private Helm repository for shared charts.

A read-only credential template per team, using GitHub Apps. The trailing slash keeps `shop/` from matching `shop-legacy/`:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: creds-shop
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repo-creds
stringData:
  url: https://git.example.com/shop/
  githubAppID: "1001"
  githubAppInstallationID: "2001"
  githubAppEnterpriseBaseUrl: https://git.example.com/api/v3
  githubAppPrivateKey: |
    -----BEGIN RSA PRIVATE KEY-----
    ...
    -----END RSA PRIVATE KEY-----
---
apiVersion: v1
kind: Secret
metadata:
  name: creds-payments
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repo-creds
stringData:
  url: https://git.example.com/payments/
  githubAppID: "1001"
  githubAppInstallationID: "2002"
  githubAppEnterpriseBaseUrl: https://git.example.com/api/v3
  githubAppPrivateKey: |
    -----BEGIN RSA PRIVATE KEY-----
    ...
    -----END RSA PRIVATE KEY-----
```

A project-scoped repository for payments, with no credentials of its own, so it inherits from `creds-payments`, and with LFS enabled (a repository-only setting):

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: repo-payments-deploy
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository
stringData:
  url: https://git.example.com/payments/deploy.git
  project: payments
  enableLfs: "true"
```

A private Helm repository with its own credentials, available to any project whose `sourceRepos` allows it:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: repo-shared-charts
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository
stringData:
  url: https://charts.example.com/shared
  type: helm
  name: shared
  username: argocd-reader
  password: example-only-not-a-real-password
```

The Git server uses a certificate from the company CA, so Ravi registers the CA for the host:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-tls-certs-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-tls-certs-cm
    app.kubernetes.io/part-of: argocd
data:
  git.example.com: |
    -----BEGIN CERTIFICATE-----
    ...
    -----END CERTIFICATE-----
```

The payments project restricts its sources explicitly. The scoped repository would be allowed anyway, but the explicit list documents intent and keeps other repositories out:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/payments/*
    - https://charts.example.com/shared
  destinations:
    - name: prod
      namespace: payments
  clusterResourceWhitelist: []
```

Asha's Application in the payments project:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-api
  namespace: argocd
spec:
  project: payments
  source:
    repoURL: https://git.example.com/payments/deploy.git
    targetRevision: main
    path: apps/api
  destination:
    name: prod
    namespace: payments
```

When the controller reconciles it, `GetRepository("https://git.example.com/payments/deploy.git", "payments")` finds `repo-payments-deploy` (same normalised URL, same project), sees no credentials, and copies the GitHub App fields from `creds-payments` (longest prefix that matches). `GetGitCreds` returns GitHub App credentials, and the repo server fetches with an installation token through askpass. An Application in the shop project pointing at the same URL would find no shop-scoped or unscoped repository Secret, would still match `creds-payments` by prefix, but would be stopped earlier by the shop project's `sourceRepos`.

> [!info] Built from
> `argo-cd` `docs/operator-manual/argocd-repo-creds.yaml`, `docs/operator-manual/argocd-repositories.yaml`, `docs/operator-manual/declarative-setup.md`, `docs/user-guide/private-repositories.md`, `docs/user-guide/projects.md`, and `util/db/repository_secrets.go` at v3.6.3. Names, IDs and keys are illustrative.

## Under the hood

From an Application to an authenticated `git fetch`, in the order the code runs (all `argo-cd` at v3.6.3):

1. **`controller/state.go`, `GetRepoObjs` and `evaluateRevisionChanges`.** Call `m.db.GetRepository(ctx, source.RepoURL, proj.Name)` for each source, and `ListHelmRepositories` plus `GetAllHelmRepositoryCredentials` for Helm dependencies; the request to the repo server carries `Repo`, `Repos` and `HelmRepoCreds`.
2. **`util/db/repository.go`, `GetRepository`.** `getRepository` asks the backend `RepositoryExists(..., allowFallback=true)` and `GetRepository`; if nothing exists, returns a bare `Repository{Repo: url}`. Then `enrichCredsToRepo`.
3. **`util/db/repository_secrets.go`, `getRepositorySecret`.** Lists `repository` Secrets through `listSecretsByType` (informer, label selector, Argo CD namespace), matches with `git.SameURL`, prefers an exact project, falls back to unscoped. `secretToRepository` parses the keys.
4. **`enrichCredsToRepo` and `GetRepositoryCredentials`.** If `HasCredentials` is false, `getRepoCredsSecret` lists `repo-creds` Secrets and `getRepositoryCredentialIndex` picks the longest normalised prefix; `secretToRepoCred` parses it; `Repository.CopyCredentialsFrom` merges; `InheritedCreds` is set.
5. **Repo server, `reposerver/repository/repository.go`.** `newClient` and the resolve functions call `repo.GetGitCreds(s.gitCredsStore)`, where the store is the askpass server started in `cmd/argocd-repo-server/commands/argocd_repo_server.go`.
6. **`pkg/apis/application/v1alpha1/repository_types.go`, `GetGitCreds`.** Chooses HTTPS, SSH, GitHub App, Google Cloud, Azure workload identity or Azure service principal in that order, with `getCAPath` for the host's TLS bundle.
7. **`util/git/client.go`.** `LsRemote` uses go-git with `newAuth`; `Fetch` and `Checkout` use `runCredentialedCmd`, which calls `creds.Environ()`, adds `--config-env http.extraHeader=...` for header-based auth, runs `git`, closes (removing the nonce and temporary files), and humanises authentication errors.
8. **`util/askpass/server.go` and `cmd/argocd-git-ask-pass`.** `GetCredentials(nonce)` answers the helper that `git` runs; `Remove` deletes the entry afterwards.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `failed to authenticate to git repository "...": no credentials matched this URL` | No repository Secret and no template matched; often an SSH URL with only an HTTPS template, or the reverse | Add a template in the URL form the Applications use; check normalisation (scp versus `ssh://` versus HTTPS) |
| A repository uses the wrong credential | A repository Secret with its own credentials blocks the template; or a shorter template matched because the longer one's URL differs in form; or a template prefix without a trailing slash matched a neighbour | `argocd repo get <url>` and check `InheritedCreds`; remove credentials from the repository Secret; end template URLs with `/` |
| Credentials from a template ignored for one repository | That repository Secret has a TLS client certificate (counts as credentials) | Put the username and password on the repository Secret, or remove the certificate and put it on the template |
| `Found multiple credentials for repoURL` in logs | Two repository Secrets for the same URL and project, or two templates with prefixes of equal length | Delete the duplicate; the winner is not defined |
| Repository shows `Configuration error - please check the server logs` | A boolean or integer key could not be parsed | Fix the value (`"true"`, `"false"`, digits) |
| `x509: certificate signed by unknown authority` | Private CA not in `argocd-tls-certs-cm` for that host | `argocd cert add-tls <host> --from ca.pem`; wait for the ConfigMap volume to update |
| SSH `Host key verification failed` | Host not in `argocd-ssh-known-hosts-cm` | `ssh-keyscan <host> \| argocd cert add-ssh --batch` after verifying the key out of band |
| GitHub App works for one org but not another | Installation ID belongs to one organisation; auto-discovery uses the organisation in the repository URL | One template per organisation with its own installation, or omit the ID |
| A project-scoped repository was added but Applications fail later | Created declaratively or through a client that skips `ValidateAccess`; the server does not test scoped repositories on create | Add it with `argocd repo add --project`, or check `argocd repo get <url> --project <proj>` right after creating it |
| Old repositories disappeared after upgrading to v3.0 | They were configured in `argocd-cm`, which is no longer read | Recreate them as labelled Secrets |
| GitLab repository fails with a redirect | URL without `.git`; Argo CD does not follow 301 redirects | Add the `.git` suffix |

## Debugging

- **What does Argo CD think the repository is?** `argocd repo get <url>` (add `--project <proj>` for a scoped repository) and `argocd repo list` show the type, project, connection state, username and whether credentials were inherited. Passwords are never shown.
- **Which templates exist?** `argocd repocreds list` shows template URLs. Compare each against the normalised repository URL by hand: lower-case, no `.git`, scp form rewritten.
- **Test a credential before saving it.** `argocd repo add <url> ...` tests the connection for unscoped repositories (the API server's `ValidateAccess` and `testRepo`); a failure prints the server's error.
- **Read the Secrets directly** (as a cluster admin): `kubectl -n argocd get secret -l argocd.argoproj.io/secret-type=repository` and `-l argocd.argoproj.io/secret-type=repo-creds`. Check labels and namespace first; an unlabelled Secret is invisible to Argo CD.
- **Logs.** In the API server and controller: `Found multiple credentials for repoURL: ...`, `Error while parsing repository secret '...'`, and `secret "..." doesn't have the proper "argocd.argoproj.io/secret-type" label: please fix the secret or delete it` (when the API tries to create a repository whose generated Secret name already exists without the label). In the repo server: the humanised authentication error, and the warning `temporarily disabling strict host key checking ...` for insecure SSH repositories.
- **Metrics.** `argocd_git_request_total{request_type="ls-remote"|"fetch"}` and `argocd_git_lsremote_fail_total`, `argocd_git_fetch_fail_total` on the repo server show whether authentication failures are widespread or limited to one repository ([[04 - The Repo Server]]).
- **Certificates.** `argocd cert list --cert-type https` and `--cert-type ssh` list what the repo server trusts.

## When to use which mechanism

| Situation | Use | Trade-off |
|---|---|---|
| Many repositories under one organisation or group, one team | One `repo-creds` template with a trailing-slash prefix | Every repository under the prefix gets the credential; `sourceRepos` must do the limiting |
| Many teams on one Git server | One template per team prefix, each with a credential that can read only that team's repositories | More Secrets, but a leak or misuse is contained |
| One repository needs a different identity | A `repository` Secret with its own credentials | Templates no longer apply to it |
| Tenants add their own repositories | Project-scoped repositories with `repositories, create, <project>/*` RBAC | The server does not test scoped repositories on create (the CLI does); tenants hold their own credentials |
| GitHub or GitHub Enterprise | GitHub App per organisation | Short-lived tokens, fine-grained permissions; one more component to manage |
| Cloud-hosted Git (Azure DevOps, Google Cloud) | Workload identity or the cloud's service principal type | No static secret in the cluster (workload identity), cloud-specific setup |
| Server uses a private CA | `argocd-tls-certs-cm` entry for the host | Rotation needs both certificates present during the overlap |
| "It's only a test" | `insecure: "true"` | Anyone in the network path can serve their own commits; never in production |
| Source hydrator pushes | `repository-write` and `repo-write-creds` with write access only to the hydrated branches | A separate credential from read access; see [[09 - The Source Hydrator]] |

## Sources

- `argo-cd` `docs/user-guide/private-repositories.md` at v3.6.3
- `argo-cd` `docs/operator-manual/declarative-setup.md` (Repositories, Repository Credentials, TLS and SSH sections) at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-repositories.yaml` and `docs/operator-manual/argocd-repo-creds.yaml` at v3.6.3
- `argo-cd` `docs/user-guide/projects.md` ("Project scoped Repositories and Clusters") at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/2.14-3.0.md` ("Removed support for legacy repo config in argocd-cm") at v3.6.3
- `argo-cd` `common/common.go` (secret type labels, TLS and SSH paths, GitHub App cache default) at v3.6.3
- `argo-cd` `util/db/repository.go`, `GetRepository`, `getRepository`, `enrichCredsToRepo`, `enrichWriteCredsToRepo`, `GetRepositoryCredentials`, at v3.6.3
- `argo-cd` `util/db/repository_secrets.go`, `getRepositorySecret`, `getRepoCredsSecret`, `getRepositoryCredentialIndex`, `secretToRepository`, `secretToRepoCred`, `ListRepositories`, at v3.6.3
- `argo-cd` `util/db/secrets.go`, `listSecretsByType`, `boolOrFalse`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/repository_types.go`, `HasCredentials`, `CopyCredentialsFrom`, `GetGitCreds`, `GetHelmCreds`, `GetOCICreds`, `getCAPath`, `Sanitized`, at v3.6.3
- `argo-cd` `util/git/git.go`, `NormalizeGitURL`, `SameURL`, at v3.6.3
- `argo-cd` `util/git/creds.go`, `HTTPSCreds.Environ`, `SSHCreds.Environ`, `GitHubAppCreds.Environ`, `getInstallationTransport`, `validateProxyURL`, `init`, at v3.6.3
- `argo-cd` `util/git/client.go`, `newAuth`, `runCredentialedCmd`, `humanizeAuthPromptError`, at v3.6.3
- `argo-cd` `util/askpass/server.go`, `util/askpass/common.go`, `cmd/argocd-git-ask-pass/commands`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/utils/io` (`TempDir`) at v3.6.3
- `argo-cd` `util/cert/cert.go`, `GetSSHKnownHostsDataPath`, `GetTLSCertificateDataPath`, `GetCertBundlePathForRepository`, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `GetAppProjectByName`, `GetPermittedRepos`, `GetPermittedReposCredentials`, at v3.6.3
- `argo-cd` `controller/state.go`, `GetRepoObjs`, `evaluateRevisionChanges`, at v3.6.3
- `argo-cd` `server/repository/repository.go`, `createRBACObject`, `CreateRepository`, `ValidateAccess`; `server/repocreds/repocreds.go`, at v3.6.3
- GitHub security advisories GHSA-mfgm-4p7x-3ccr, GHSA-q4f6-wc8m-r246, GHSA-j6cw-g6p4-7hch, GHSA-786q-9hcg-v9ff, GHSA-mv6w-j4xc-qpfw, from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30)

## Key takeaways

- Repositories and templates are Secrets in the Argo CD namespace with the `argocd.argoproj.io/secret-type` label: `repository`, `repo-creds`, and the write variants for the source hydrator. `argocd-cm` repository config is gone since v3.0.
- `GetRepository(url, project)` finds a repository Secret by normalised URL, preferring the same project and falling back to an unscoped one; an unregistered URL still works with whatever a template gives it.
- Templates apply only when the repository has no credentials of its own, and the longest string prefix of the normalised URL wins. End template URLs with `/`.
- `CopyCredentialsFrom` fills empty credential fields, fills empty `type`, `proxy` and `noProxy`, and always overwrites `enableOCI`, `insecureOCIForceHttp`, `forceHttpBasicAuth` and `useAzureWorkloadIdentity`.
- `GetGitCreds` picks HTTPS, then SSH, then GitHub App, then Google Cloud, then Azure.
- Passwords and app tokens reach `git` through the askpass socket with a short-lived nonce, not through the environment; SSH keys go to a temporary file in `/dev/shm`; bearer and forced basic headers do go through the environment.
- TLS trust is per host in `argocd-tls-certs-cm` with a system fallback; SSH hosts must be in `argocd-ssh-known-hosts-cm`. `insecure` disables both checks.
- Project-scoped repositories are automatically allowed sources for their project and managed with `<project>/<url>` RBAC, but templates are global and cross project lines: `sourceRepos` and narrow, read-only credentials are what contain a tenant.

## Common misconceptions

- **"A template applies to repositories under that path."** It applies to any repository whose normalised URL starts with the same characters, so `.../shop` also covers `.../shopping`.
- **"A template fills in whatever the repository is missing."** Only if the repository has no credentials at all. One credential field on the repository, even just a client certificate, turns templates off for it.
- **"I must register every repository Argo CD reads."** An unregistered URL is used with template credentials, or anonymously.
- **"Project-scoped means the credential is private to the project."** The repository Secret is, but an inherited template credential is global, and other projects can use the same template for the same URL if their `sourceRepos` allows it.
- **"The repo server stores credentials."** It receives them in each request and keeps only short-lived askpass entries, temporary files and token caches.
- **"Argo CD API users with repository access can read passwords."** The API returns sanitised repositories; the Kubernetes Secrets are the boundary.
- **"An HTTPS template also works for the SSH URL of the same repository."** Normalised HTTPS and SSH URLs differ, so they need separate templates.

## Self-check questions

1. List the four repository-related Secret types and which component uses each.
2. A template has `url: https://git.example.com/team-a` and another `url: https://git.example.com/team-a/apps`. Which one applies to `https://git.example.com/Team-A/apps/web.git`, and why?
3. A repository Secret has `url`, `tlsClientCertData` and `tlsClientCertKey`, and a matching template has a username and password. What credentials does Argo CD use for HTTPS?
4. A template sets `forceHttpBasicAuth: "false"` and the repository Secret (without credentials) sets `forceHttpBasicAuth: "true"`. What is the effective value?
5. Why do HTTPS passwords not appear in `git`'s environment, and which credential kinds are exceptions?
6. A tenant adds a project-scoped repository with a wrong password by applying a Secret. When will they find out, and would `argocd repo add --project` have behaved differently?
7. Payments and shop both have Applications with `repoURL: https://git.example.com/payments/deploy.git`. Only payments has a project-scoped repository Secret for it. What stops the shop Application from reading it?
8. Why should a credential Argo CD uses for reading never have push access?

> [!success]- Answers
> 1. `repository` and `repo-creds`: read access for the controller, API server and ApplicationSet controller, which send the merged result to the repo server. `repository-write` and `repo-write-creds`: push access for the source hydrator, used through the commit server.
> 2. The second. Both normalise to lower case (`https://git.example.com/team-a/apps/web`), both are prefixes, and `getRepositoryCredentialIndex` picks the longest.
> 3. None from the template. `HasCredentials` is true because `tlsClientCertData` is set, so `enrichCredsToRepo` does not run. `GetGitCreds` finds no password or bearer token, no SSH key, no GitHub App and so on, and returns `NopCreds`; the client certificate alone is not used for Git in that case.
> 4. `false`. `CopyCredentialsFrom` always overwrites `forceHttpBasicAuth` with the template's value when a template is applied.
> 5. `HTTPSCreds.Environ` and `GitHubAppCreds.Environ` register the secret with the askpass server under a nonce, and `git` gets it from the `argocd-git-ask-pass` helper over a Unix socket; the nonce is removed after the command. Exceptions: bearer tokens, passwords with `forceHttpBasicAuth`, and Azure tokens, which go into `ARGOCD_GIT_BEARER_AUTH_HEADER` or `ARGOCD_GIT_AUTH_HEADER`.
> 6. Only when an Application first uses it, or when someone checks the repository's connection state: nothing tests a Secret applied directly. The CLI would have caught it, because `argocd repo add` calls `ValidateAccess` (which tests the connection) before `CreateRepository`, even though `CreateRepository` itself skips the test for project-scoped repositories.
> 7. The shop project's `sourceRepos`, checked before any manifest generation. The project-scoped Secret would not be used for shop, but the global `creds-payments` template would match the URL, so the project's source restriction is the real control.
> 8. Because credentials can leak (published advisories have leaked them through errors, logs, APIs and webhooks), and a leaked push credential lets an attacker change what Argo CD deploys. Read-only credentials limit the damage to disclosure.

## Exercises

1. Read `util/db/repository_secrets.go` `getRepositoryCredentialIndex` and `util/git/git.go` `NormalizeGitURL`. For each pair, predict whether the template applies: (`git@git.example.com:shop`, `ssh://git@git.example.com/shop/app.git`), (`https://git.example.com/shop/`, `https://git.example.com/shop`), (`HTTPS://GIT.EXAMPLE.COM/Shop`, `https://git.example.com/shop/app`).
2. Design the credential layout for an instance serving 15 teams on one GitLab server, where each team has its own group. Decide templates versus repository Secrets, token scopes, `sourceRepos`, and who may create templates.
3. Read `pkg/apis/application/v1alpha1/repository_types.go` `CopyCredentialsFrom` and write a table of every field on `RepoCreds` with its merge rule. Find one field that a template sets but a repository cannot override, and explain the practical effect.
4. Trace one `git fetch` through `runCredentialedCmd`, `HTTPSCreds.Environ`, the askpass server and `argocd-git-ask-pass`. List every process and file that holds the password, and for how long.
5. Read GHSA-j6cw-g6p4-7hch and `SSHCreds.Environ`. Explain who could set the malicious proxy before the fix, how a template widened the impact, and what the fix changed.

## What changed in your mental model?

Before: you register each private repository with a credential, and templates are a shortcut for typing less. After: every source URL goes through a two-step lookup (repository Secret by normalised URL and project, then the longest string-prefix template), and the result can come from a Secret you never associated with that repository. Templates are global, skip any repository with a credential of its own, and copy fields with uneven rules. The credential then reaches `git` through a nonce and a socket rather than the environment. The boundaries that actually contain a tenant are Kubernetes RBAC on Secrets, the project's `sourceRepos`, and how little each credential can do on the Git server.

## Can you explain this to a teammate?

A teammate created a template for `https://git.example.com/platform` with an admin token so that "all platform repos just work", and wonders why a team called `platform-sandbox` can now deploy from private platform repositories. In two minutes, explain the prefix match, the role of `sourceRepos`, and what you would change in the template URL, the token and the project configuration.

## Red-team this design

> A company runs one Argo CD instance for all teams. To simplify onboarding, Ravi creates one credential template for `https://git.example.com` using a personal access token of a GitLab administrator, so every repository works without registration. All AppProjects have `sourceRepos: ["*"]` "because the template already limits access to our Git server". Team leads get `repositories, create, *` and `repositories, update, *` so they can add repositories and proxies themselves. Several old repositories have `insecure: "true"` from a migration. The Bitbucket Cloud webhook UUID is shared in a team wiki. Argo CD is on v3.5.2.

What can go wrong?

> [!success]- Discussion
> - **One credential for everything.** Any Application in any project can read any repository on the server, including other teams' secrets repositories and the platform's own bootstrap repository. With `sourceRepos: ["*"]`, nothing stops it.
> - **Admin token.** If it leaks (through an advisory like GHSA-mv6w-j4xc-qpfw or GHSA-786q-9hcg-v9ff, a log, or a plugin with `provideGitCreds`), the attacker can push to every repository, which Argo CD then deploys. Use read-only, per-team credentials or GitHub or GitLab apps with read-only scopes.
> - **Wide repository RBAC.** `repositories, update, *` lets a team lead change any repository's proxy or credentials. On v3.5.2, GHSA-j6cw-g6p4-7hch (fixed in v3.5.4) turns an SSH repository's proxy into command execution in the repo server, and GHSA-mfgm-4p7x-3ccr (fixed in v3.5.9) lets `create` alone overwrite existing repositories through upsert. Upgrade, and scope repository RBAC to `<project>/*`.
> - **Insecure repositories.** A machine in the network path can serve its own commits for those repositories, and automated sync deploys them.
> - **Shared webhook UUID.** On v3.5.2, GHSA-q4f6-wc8m-r246 (fixed in v3.5.9) lets anyone with the UUID make Argo CD send the stored credentials for a repository to a host of their choice, which here means the administrator token.
> - **Fix:** upgrade to a patched release; per-team templates with trailing-slash prefixes and read-only credentials; explicit `sourceRepos` per project; project-scoped repository RBAC; remove `insecure` and add CAs and known hosts; rotate the webhook secret and the administrator token now.

## Common interview and system-design question

*"How would you manage Git credentials for a multi-tenant Argo CD instance?"* A strong answer covers storage (labelled Secrets in the Argo CD namespace, Kubernetes RBAC on Secrets as the real boundary, ideally synced from a secrets manager), resolution (repository Secret by normalised URL and project, then the longest template prefix, only when the repository has no credentials), scoping (one read-only credential per team or organisation, trailing-slash prefixes, GitHub or GitLab apps over personal tokens, separate write credentials for the hydrator), tenant self-service (project-scoped repositories with `<project>/*` RBAC, explicit `sourceRepos`), transport (askpass nonce, known hosts and CA bundles, no `insecure`), and incident readiness (rotation, advisories, metrics for authentication failures). Strong candidates point out that templates cross project lines, so the project's `sourceRepos` and the credential's own scope on the Git server are what actually contain a tenant.

## What to build next

Read [[09 - The Source Hydrator]], which adds write credentials and a second component that holds them. Then read [[05 - Secrets in GitOps]] for how to keep these Secrets themselves out of Git, and [[05 - Threat Model - Multi-Tenant Argo CD]] for the tenant-isolation analysis. If you run an instance, list its `repo-creds` Secrets and check each URL for a missing trailing slash and each credential for more access than reading.

**Next:** [[09 - The Source Hydrator]]
