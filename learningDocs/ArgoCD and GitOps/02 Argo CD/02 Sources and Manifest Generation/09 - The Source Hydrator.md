#argocd #app-controller #manifests #promotion #repo-layout

# The source hydrator

> [!abstract] What you will learn
> - What the source hydrator is (Beta at v3.6.3): Argo CD rendering a "dry" source and committing the plain YAML to a Git branch, then syncing from that branch.
> - The three parts of `spec.sourceHydrator` (`drySource`, `syncSource`, `hydrateTo`) and how they map to what is rendered, where it is pushed and what is synced.
> - How the application controller decides when to hydrate, groups Applications that share a destination branch, and produces one commit for all of them.
> - What the commit server writes to the branch (`manifest.yaml`, `hydrator.metadata`, `README.md`, `.gitattributes`), how git notes stop duplicate commits, and what is never deleted.
> - How write credentials, project permissions and branch protection fit together, and why the AppProject is now also the boundary for what Argo CD may push.
> - How to use `hydrateTo` for pull-request promotion, commit tracing trailers, and commit signing.
> - The limitations and failure modes you will meet: determinism, secrets, shared branches, retries and `manifest-generate-paths`.

## The problem

Argo CD normally renders manifests at reconcile time, in the repo server, from Helm charts, Kustomize overlays and plugins ([[01 - Application Sources and Tool Detection]]). That is convenient, but the YAML that actually reaches the cluster never exists in Git. A one-line change to a values file or a shared base can change hundreds of resources across environments, and the reviewer sees only the one line. Auditors cannot answer "what exactly was deployed on Tuesday" from Git alone. A chart re-published under the same version, or a remote base on a branch, can change the output without any commit at all.

The *rendered manifests pattern* fixes this by committing the rendered output to Git and deploying only that. Teams used to build it with CI jobs that run `helm template` or `kustomize build` and push to an environment branch. The source hydrator builds it into Argo CD: the controller renders the dry source with the same repo server it uses for everything else, and a new component, the commit server, pushes the result to a branch that the Application then syncs from.

> [!warning] Beta
> `docs/operator-manual/feature-maturity.md` at v3.6.3 lists the Source Hydrator (introduced in v2.14.0) as **Beta**, covering `spec.sourceHydrator.*`, `hydrator.enabled` in `argocd-cmd-params-cm` and `ARGOCD_HYDRATOR_ENABLED` on the controller and API server. Beta features carry no backward-compatibility guarantee. Two related features are **Alpha** according to `docs/user-guide/source-hydrator.md`: source integrity verification of the dry commit (since v3.5) and signing hydrated commits (since v3.6).

## Dry, hydrated and synced

The hydrator separates three locations that a normal Application collapses into one `source`.

```mermaid
flowchart LR
    DRY["drySource<br/>repo, path, targetRevision<br/>plus helm, kustomize, directory or plugin"]
    RS["repo-server<br/>renders at one dry SHA"]
    CTRL["application controller<br/>hydrator"]
    CS["commit server<br/>git clone, write, commit, push"]
    HT["hydrateTo branch (optional)<br/>staging, for example environments/prod-next"]
    SY["syncSource<br/>repo, branch, path"]
    K8S["destination cluster"]
    DRY --> RS
    RS -->|"objects"| CTRL
    CTRL -->|"CommitHydratedManifests"| CS
    CS -->|"push"| HT
    CS -->|"push, when hydrateTo is not set"| SY
    HT -.->|"pull request or other promotion, outside Argo CD"| SY
    SY -->|"normal sync"| K8S
```

The types are in `pkg/apis/application/v1alpha1/types.go`:

| Field | Meaning |
|---|---|
| `drySource.repoURL`, `path`, `targetRevision` | Where the unrendered configuration lives |
| `drySource.helm`, `kustomize`, `directory`, `plugin` | The same tool options as a normal `source` |
| `syncSource.targetBranch` | The branch Argo CD syncs from; also the branch it pushes to when `hydrateTo` is not set |
| `syncSource.path` | The directory for this Application's hydrated output. Required, and must not be the repository root (CRD pattern `^.{2,}\|[^./]$`, plus `IsRootPath` in the hydrator) |
| `syncSource.repoURL` | Optional separate repository for hydrated output; defaults to `drySource.repoURL` |
| `hydrateTo.targetBranch` | Optional staging branch to push to instead of `syncSource.targetBranch`; repository and path are inherited from `syncSource` |

Two helper methods tie these together. `ApplicationSpec.GetSource()` returns `SourceHydrator.GetSyncSource()` when a hydrator is configured, so every normal code path (refresh, diff, sync) sees a plain source pointing at the sync branch and path. `ApplicationSpec.GetHydrateToSource()` returns where the commit server should push: the `hydrateTo` branch if set, else the sync branch, always with the sync source's repository and path.

## Turning it on

The hydrator is off by default. Three things are needed (`docs/user-guide/source-hydrator.md`):

1. The commit server. The `*-install-with-hydrator.yaml` manifests include it; otherwise deploy `manifests/base/commit-server`. It listens on 8086 for gRPC and 8087 for metrics (`common/common.go`), and the controller finds it at `argocd-commit-server:8086` (`--commit-server`).
2. `hydrator.enabled: "true"` in `argocd-cmd-params-cm`, then a restart of the application controller and API server. On the controller this creates the `Hydrator` (`controller/appcontroller.go`, `NewApplicationController`); on the API server it enables the write-repository APIs, which otherwise answer `hydrator is disabled`.
3. Credentials: a read credential for the dry source, as for any source, and a **write** credential for the destination: a Secret labelled `repository-write`, or a `repo-write-creds` template. Read and write credentials are deliberately separate Secrets. How they are matched is in [[08 - Private Repositories and Credential Templates]].

The commit server's internals (process, askpass socket, metrics, deployment) are covered in [[08 - The Commit Server]]. This chapter follows the hydration flow end to end.

## When hydration runs

The controller has two extra work queues when the hydrator is enabled: `app_hydration_queue`, keyed by Application, and `manifest_hydration_queue`, keyed by a *hydration key*. Every Application update that the controller processes also adds the Application to the first queue.

```mermaid
sequenceDiagram
    participant Q1 as "app hydrate queue"
    participant H as "Hydrator"
    participant RS as "repo-server"
    participant Q2 as "hydration queue"
    participant CS as "commit server"
    participant G as "Git"
    Q1->>H: "ProcessAppHydrateQueueItem(app)"
    H->>RS: "resolve dry targetRevision (EvaluateAppRevisionsChanges)"
    H->>H: "appNeedsHydration: new SHA, spec changed, hard request, retry?"
    H->>Q2: "add hydration key (dry repo, dry revision, dest repo, dest branch)"
    Q2->>H: "ProcessHydrationQueueItem(key)"
    H->>H: "find all apps with this key, mark Hydrating, validate"
    H->>RS: "render first app at targetRevision, get dry SHA"
    H->>RS: "render the other apps at that same SHA, in parallel"
    H->>RS: "GetRevisionMetadata(dry SHA)"
    H->>CS: "CommitHydratedManifests(write creds, paths, metadata)"
    CS->>G: "fetch, checkout, write, commit, push, add note"
    CS-->>H: "hydrated SHA"
    H->>H: "status Hydrated, request refresh of each app"
```

`Hydrator.appNeedsHydration` (`controller/hydrator/hydrator.go`) decides, in this order:

| Condition | Result |
|---|---|
| No `spec.sourceHydrator` | No |
| No previous hydrate operation | Yes |
| Current operation is `Hydrating` | No, already in progress |
| `argocd.argoproj.io/hydrate: hard` annotation | Yes |
| `spec.sourceHydrator` differs from the one used for the last operation | Yes |
| Last operation `Failed` and a refresh or hydrate request is present | Yes, retry now |
| Last operation `Failed` more than 2 minutes ago | Yes |
| Last operation `Failed` within 2 minutes and no `lastComparedDryRevision` | No, wait out the cooldown |
| Otherwise | Ask the repo server whether the dry revision has changes (`newRevisionHasChanges`), honouring `manifest-generate-paths` |

The annotation `argocd.argoproj.io/hydrate` is set by `argocd app get --refresh` (`normal`) and `--hard-refresh` (`hard`), and by webhooks for the dry repository (`normal`). Its companion `argocd.argoproj.io/hydrate-timestamp` makes sure a request that arrives during a running hydration is not lost: the annotations are removed at the end only if the timestamp is unchanged. If an Application stays in `Hydrating` longer than the controller's resync period (`statusRefreshTimeout`, the `--app-resync` value), it is re-queued, which recovers from a crashed worker.

### The hydration key and atomic groups

`getHydrationQueueKey` builds the key from the normalised dry repository URL, the dry `targetRevision` string, the normalised destination repository URL and the destination branch (the `hydrateTo` branch if set). All Applications with the same key are hydrated together into **one commit**. The workqueue never hands one key to two workers, so the group is processed exclusively. `--hydration-processors` (default 5, `controller.hydration.processors`) sets how many different keys run in parallel.

`ProcessHydrationQueueItem` then works on the whole group:

1. **Mark** every Application `Hydrating` (`markAppsHydrating`).
2. **Validate** every Application (`validateApplications`): its project must be processable; the project's `sourceRepos` must permit the dry source **and** the destination repository; the destination path must not be the repository root; no two Applications may use the same destination repository and path. If any Application fails, every Application in the group fails: the invalid ones with their own error, the rest with `cannot hydrate because application <name> has an error` (or `and N more have errors`). Hydration is all or nothing.
3. **Render.** `hydrate` renders the first Application at its `targetRevision` to obtain a concrete dry SHA, then renders all the others at that SHA in parallel, so every path in the commit comes from the same dry commit. If the first Application's last successful hydration already used that SHA, it stops here and reuses the previous hydrated SHA (`Skipping hydration since the DRY commit was already hydrated`).
4. **Credentials.** If all Applications are in one project, it asks for write credentials with that project; otherwise with an empty project, which only matches unscoped `repository-write` Secrets (and `repo-write-creds` templates). If none are found, it logs `no credentials found for repo, continuing without credentials` and tries anyway.
5. **Commit.** It renders the commit message from the `sourceHydrator.commitMessageTemplate` key in `argocd-cm` (or the default), reads the README template and author settings, and calls the commit server.
6. **Finish.** On success, each Application gets `currentOperation.phase: Hydrated`, the dry and hydrated SHAs, `lastSuccessfulOperation`, and a normal refresh request (set through the refresh annotation, because the Application may belong to another controller shard). On failure, each gets `phase: Failed` with `Failed to hydrate: <error>`.

### How the dry source is rendered

The controller's `GetRepoObjs` for the hydrator (`controller/hydrator_dependencies.go`) calls the normal manifest path with `noCache` and `noRevisionCache` both true (the code carries `FIXME: use cache and revision cache`) and with `sendRuntimeState` false. Two consequences:

- Every hydration is a fresh render; the repo server's manifest cache is bypassed.
- The destination cluster's Kubernetes version and API list are not sent. Charts that branch on `.Capabilities` render against the repo server's defaults, not against the cluster the Application targets. That is what makes the output reproducible from Git alone, and it is also a difference from normal rendering you must plan for.

It then strips Argo CD's tracking label or annotation from every object (`RemoveAppInstance`). The upstream docs explain why: "To maintain reproducibility and determinism in the Hydrator's output, Argo CD-specific metadata (such as `argocd.argoproj.io/tracking-id`) is not written to Git during hydration." Tracking metadata is added again at sync time, as for any source ([[04 - Resource Tracking]]).

If the project has a source integrity policy that covers the dry source, the repo server's verification result must be present and pass, or hydration fails with `source integrity verification failed for app ...` (Alpha).

## What the commit server writes

The step-by-step walk through one request (fresh clone, orphan or new branch creation, the git-note short cut, `WriteForPaths`, signing and push) is in [[08 - The Commit Server]]. In short, for each Application path the server rewrites `manifest.yaml` in full, and only if that file changed does it also rewrite the path's `hydrator.metadata` (the dry SHA, repository URL and the exact commands the repo server ran) and `README.md`. At the branch root it writes `hydrator.metadata` (the dry commit's repository URL, SHA, author, date, subject, body and references) and a `.gitattributes` that marks `**/README.md` and `**/hydrator.metadata` as `linguist-generated=true`. If no `manifest.yaml` changed, it only adds a note recording the dry SHA and creates no commit.

```text
environments/prod                  (branch)
├── .gitattributes                 rewritten on every hydration
├── hydrator.metadata              dry commit metadata, repository level
└── apps
    ├── payments-api
    │   ├── manifest.yaml          every rendered object
    │   ├── hydrator.metadata      dry SHA, repo URL, render commands
    │   └── README.md              how to reproduce the render
    └── payments-worker
        └── ...
```

Some consequences are easy to miss:

- **Nothing is deleted.** `manifest.yaml` is fully rewritten, so a resource removed from the dry source disappears from it and is pruned at sync if pruning is enabled. But other files in the path are left alone, and when an Application's path changes or the Application is deleted, its old directory stays in the branch. The docs call this intentional, to avoid deleting CI configuration or other files.
- **The repository root is touched.** The upstream docs say "The repository root is never written to", but at v3.6.3 that holds only for manifests: the root `hydrator.metadata` and `.gitattributes` are rewritten on every hydration that gets past the git-note check ([[08 - The Commit Server]] has the code path). A hand-written `.gitattributes` on a hydrated branch is overwritten, so keep hydrated branches for hydrated content only.
- **Only manifest changes create commits.** A dry commit that does not change any `manifest.yaml` (a README edit, say) produces only a note. That keeps the hydrated history meaningful: every commit there changes what is deployed.
- **The note is per destination branch.** Two Argo CD instances hydrating the same dry source to the same branch will see each other's notes and skip; the docs say to give each instance its own branch.

## Promotion with hydrateTo

Without `hydrateTo`, the hydrator pushes straight to the branch the Application syncs from: a merged dry change is rendered and, with automated sync, deployed. With `hydrateTo`, it pushes to a staging branch and stops. Argo CD "will not create a PR or otherwise facilitate moving those changes to the `syncSource` branch"; something else must move them, typically a pull request from `environments/prod-next` to `environments/prod` that a human or a promotion tool reviews and merges. Because the pull request diff is rendered YAML, the reviewer sees exactly which resources change. A webhook for the sync repository then triggers a normal refresh and sync.

This is one of several promotion designs; [[06 - Environments and Promotion Models]] compares them and [[04 - Promotion Pipelines]] shows them end to end. The upstream docs mention GitOps Promoter (in `argoproj-labs`) as one tool that merges `hydrateTo` branches.

## Commit tracing

A CI job that bumps an image tag in the dry repository can link the hydrated commit back to the code commit with git trailers, all optional: `Argocd-reference-commit-author`, `-sha` (5 to 40 hex characters), `-subject`, `-body` (a JSON string), `-repourl` and `-date` (ISO 8601). The repo server parses them when it reads the commit (`util/git/client.go`, `RevisionMetadata` calls `GetReferences`) and returns them as `references` from `GetRevisionMetadata`; `hydrator.GetCommitMetadata` removes the recognised, valid trailers from the body. The result appears in the root `hydrator.metadata` and is available to both templates as `.metadata.references`. Only one reference is supported; if a trailer repeats, the last one wins.

The commit message template (`sourceHydrator.commitMessageTemplate`) and README template (`sourceHydrator.readmeMessageTemplate`) in `argocd-cm` are Go `text/template` with Sprig functions, minus `env`, `expandenv` and `getHostByName`, which `util/hydrator/template.go` and `commitserver/commit/hydratorhelper.go` delete "to avoid allowing the user to learn things about the environment". The dry commit's author, subject and body are passed as data, not parsed as templates.

## Credentials, permissions and the push boundary

The hydrator gives Argo CD a new power: pushing to Git. Who can direct that power?

- **Write credentials** are found by destination repository URL (and project, when the group is single-project), exactly like read credentials but from `repository-write` and `repo-write-creds` Secrets. Project-scoped write Secrets only work when every Application writing to that repository and branch is in the same project.
- **Authorisation** to hydrate into a repository is the AppProject's `sourceRepos`: both the dry repository and the destination repository must be permitted (checked in `validateApplications`, and at Application validation in `util/argo/argo.go`). The branch and path are chosen by whoever writes the Application.
- **RBAC** for managing write repositories is the separate `write-repositories` resource, with the same `<project>/<url>` object convention as `repositories`.

So anyone who can create or edit an Application in a project that permits repository R can make Argo CD push, with R's write credential, to any branch of R they name, writing `manifest.yaml`, `README.md` and `hydrator.metadata` into any non-root directory, plus the two root files. Argo CD will not push to the root, will not delete files, and will reject two Applications claiming the same path in one group, but it does not restrict branch names.

> [!danger] Protect the branches, not just the credential
> Give the write credential push access only to the hydrated branches, prefixed (for example `environments/*`), and protect every other branch, especially the dry branches that CI and humans merge into. The upstream best practice: "Argo CD should be the only thing pushing hydrated manifests to the hydrated branches", enforced with branch protection. Better still, hydrate into a separate repository (`syncSource.repoURL`) whose only writer is Argo CD, and keep `sourceRepos` for that repository to the projects that need it.

Two further security notes:

- **Secrets must not be rendered.** Anything the dry render produces is committed. The docs: "Do not use the source hydrator with any tool that injects secrets into your manifests as part of the hydration process (for example, Helm with SOPS or the Argo CD Vault Plugin). These secrets would be committed to git." Use a secrets operator on the cluster ([[05 - Secrets in GitOps]]).
- **The commit server holds write credentials and listens without TLS.** The controller sends the write credentials in each gRPC request over a plaintext connection (`commitserver/apiclient/clientset.go` uses insecure transport credentials). The stock NetworkPolicy (`manifests/base/commit-server/argocd-commit-server-network-policy.yaml`) admits port 8086 only from the application controller. Keep it.

### Signing and verification (Alpha)

If the project verifies signatures on the sync repository, unsigned hydrated commits will fail verification at sync. Since v3.6 the commit server can sign: set `commitserver.signing.key.path` (and, for a protected key, `commitserver.signing.key.passphrase.file`) in `argocd-cmd-params-cm`, pointing at a mounted Secret. With a key configured, the commit server fails at startup if the key is invalid, verifies each commit's signature locally before pushing (`CommitSignatureStatus`, `MatchesSigningKey`), and never falls back to unsigned commits; failures are counted in `argocd_commitserver_signing_failure_total`. Add the public key to `argocd-gpg-keys-cm` and to the project's source integrity policy. A merge made by another tool (for example a pull request merge from `hydrateTo`) is signed by that tool's key, which must also be trusted.

## Example

The payments team keeps a Helm chart in `https://git.example.com/payments/config.git`. Ravi wants rendered output in a separate repository, `https://git.example.com/payments/deploy.git`, with production changes promoted by pull request.

Enable the hydrator and set commit author and message:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  hydrator.enabled: "true"
  controller.hydration.processors: "5"
```

```yaml
# not-validated: argocd-cm fragment whose value is a Go template
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  commit.author.name: "Argo CD Hydrator"
  commit.author.email: "argocd-hydrator@example.com"
  sourceHydrator.commitMessageTemplate: |
    {{.metadata.drySha | trunc 7}}: {{ .metadata.subject }}
    {{- range $ref := .metadata.references }}
    {{- if and $ref.commit $ref.commit.sha }}

    Code-Commit: {{ $ref.commit.sha }}
    {{- end }}
    {{- end }}
```

A read credential for the dry repository and a write credential for the deploy repository. The write token can push only to `environments/*` on `deploy`; branch protection on the Git server enforces that.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: repo-payments-config
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository
stringData:
  url: https://git.example.com/payments/config.git
  project: payments
  username: argocd-reader
  password: example-read-only-token
---
apiVersion: v1
kind: Secret
metadata:
  name: repo-write-payments-deploy
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository-write
stringData:
  url: https://git.example.com/payments/deploy.git
  project: payments
  username: argocd-hydrator
  password: example-push-token-environments-only
```

The project permits both repositories, and nothing else:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/payments/config.git
    - https://git.example.com/payments/deploy.git
  destinations:
    - name: staging
      namespace: payments
    - name: prod
      namespace: payments
```

Staging hydrates straight into the branch it syncs from. Production hydrates into `environments/prod-next`; a reviewed pull request moves changes to `environments/prod`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-api-staging
  namespace: argocd
spec:
  project: payments
  sourceHydrator:
    drySource:
      repoURL: https://git.example.com/payments/config.git
      targetRevision: main
      path: charts/payments-api
      helm:
        valueFiles:
          - values-staging.yaml
    syncSource:
      repoURL: https://git.example.com/payments/deploy.git
      targetBranch: environments/staging
      path: apps/payments-api
  destination:
    name: staging
    namespace: payments
  syncPolicy:
    automated:
      prune: true
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-api-prod
  namespace: argocd
spec:
  project: payments
  sourceHydrator:
    drySource:
      repoURL: https://git.example.com/payments/config.git
      targetRevision: main
      path: charts/payments-api
      helm:
        valueFiles:
          - values-prod.yaml
    syncSource:
      repoURL: https://git.example.com/payments/deploy.git
      targetBranch: environments/prod
      path: apps/payments-api
    hydrateTo:
      targetBranch: environments/prod-next
  destination:
    name: prod
    namespace: payments
  syncPolicy:
    automated:
      prune: true
```

When Asha merges a values change to `main`, both Applications see a new dry SHA. They have different hydration keys (different destination branches), so they hydrate as two groups, each producing at most one commit. Staging is synced right away from `environments/staging`. Production gets a commit on `environments/prod-next`; the pull request into `environments/prod` shows the rendered diff of `apps/payments-api/manifest.yaml`, and only its merge changes what production syncs. Because both Applications use project-scoped Secrets and are in one project, the single-project credential lookup finds them.

> [!info] Built from
> `argo-cd` `docs/user-guide/source-hydrator.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `pkg/apis/application/v1alpha1/types.go` (`SourceHydrator`, `DrySource`, `SyncSource`, `HydrateTo`) and `controller/hydrator/hydrator.go` at v3.6.3. Names, branches and tokens are illustrative.

## Under the hood

The hydration path, in the order the code runs (all `argo-cd` at v3.6.3):

1. **`controller/appcontroller.go`.** With `hydratorEnabled`, `NewApplicationController` creates the two queues and `hydrator.NewHydrator(&ctrl, appResyncPeriod, commitClientset, repoClientset, db)`. The Application informer's update handler adds each Application to `appHydrateQueue`; `Run` starts one worker for that queue and `normalizeHydrationProcessors(hydrationProcessors)` workers for `hydrationQueue`.
2. **`controller/hydrator/hydrator.go`, `ProcessAppHydrateQueueItem`.** Calls `appNeedsHydration`, persists `lastComparedDryRevision` when the resolved dry SHA changed, re-queues stuck `Hydrating` operations after `statusRefreshTimeout`, and either adds the hydration key or removes the hydrate annotations.
3. **`ProcessHydrationQueueItem`.** `getAppsForHydrationKey` (all processable apps with the same key), `markAppsHydrating`, `validateApplications`, then `hydrate`.
4. **`hydrate` and `getManifests`.** Render through `Dependencies.GetRepoObjs` (`controller/hydrator_dependencies.go`, which calls `appStateManager.GetRepoObjs` with no caches and no runtime state, then `RemoveAppInstance`), check source integrity, marshal each object to JSON as `HydratedManifestDetails`, collect `PathDetails` (path, manifests, commands). Then `getRevisionMetadata` (repo server `GetRevisionMetadata`), `GetWriteCredentials` (`db.GetWriteRepository`), `getTemplatedCommitMessage` (`util/hydrator`), and `CommitHydratedManifests`.
5. **`commitserver/commit/commit.go`, `CommitHydratedManifests` and `handleCommitRequest`.** Metrics wrapper, branch lock, `initGitClient` (clone, fetch, set author), checkouts, `IsHydrated`, `WriteForPaths`, `AddNote` or commit, optional signature verification, `Push`, `AddNote`.
6. **`commitserver/commit/hydratorhelper.go`.** `WriteForPaths`, `writeMetadata`, `writeGitAttributes`, `writeManifests`, `writeReadme`, `IsHydrated`, `AddNote`.
7. **Back in the controller.** Status set to `Hydrated` or `Failed` for every app in the group; `RequestAppRefresh` sets the refresh annotation so the shard that owns each Application refreshes and syncs from `GetSyncSource()`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `currentOperation.phase: Failed` with `cannot hydrate because application X has an error` | Another Application with the same hydration key is invalid; groups are all or nothing | Fix the named Application; avoid sharing destination branches across unrelated teams |
| `application repo ... is not permitted in project` or `destination repo ... is not permitted in project` | `sourceRepos` lacks the dry or destination repository | Add both to the project |
| `app is configured to hydrate to the repository root ...` | `syncSource.path` is `.`, empty or `/` | Use a subdirectory |
| `app X hydrator uses the same destination` | Two Applications in one group write to the same repository and path | Give each its own path |
| `failed to push` from the commit server, or `no credentials found for repo, continuing without credentials` | No matching write credential, or the credential lacks push access to that branch | Add a `repository-write` Secret or `repo-write-creds` template; for multi-project groups it must be unscoped; check branch protection |
| New Applications from an ApplicationSet are never hydrated | Hydration runs per dry commit; the dry SHA was already hydrated for that key | Push an empty commit to the dry source, or hard-hydrate (`argocd app get <app> --hard-refresh`) |
| Changes on the dry branch do not reach the cluster | `hydrateTo` is set and nobody promoted the staging branch; or `manifest-generate-paths` filtered the commit | Merge the staging branch; check the annotation's paths |
| Rendered output differs from what normal rendering produced | No runtime state sent (`.Capabilities` defaults), unpinned chart dependencies or remote bases, non-deterministic template functions | Pin everything, set `kubeVersion` and `apiVersions` in the source if charts need them, avoid `lookup` and random functions |
| Hydration retries only every 2 minutes after a failure | The failure cooldown in `appNeedsHydration` | Refresh or hard-refresh to retry immediately |
| Deleted Application's directory is still in the branch | Hydrator never deletes files | Remove the directory by hand or with a cleanup job |
| A custom `.gitattributes` on the hydrated branch keeps reverting | `writeGitAttributes` rewrites it on every hydration | Do not keep hand-written files on hydrated branches |
| Sync fails signature verification after enabling it | Hydrated commits are unsigned, or a promotion merge is signed by a key that is not trusted | Configure commit-server signing; trust the merger's key too |
| Secrets appear in the hydrated repository | A plugin or Helm secrets tool rendered them | Remove them from history and rotate; move to a cluster-side secrets operator |

## Debugging

- **Status.** `kubectl -n argocd get application <app> -o jsonpath='{.status.sourceHydrator}'` shows `currentOperation` (phase, message, `drySHA`, `hydratedSHA`, start and finish times), `lastSuccessfulOperation` and `lastComparedDryRevision`. The UI shows the same on the Application.
- **Force a check or a re-hydration.** `argocd app get <app> --refresh` sets `argocd.argoproj.io/hydrate: normal`; `--hard-refresh` sets `hard`. Or patch the annotation directly, as the upstream docs show with `kubectl patch application ... -p '{"metadata": {"annotations": {"argocd.argoproj.io/hydrate": "hard"}}}'`.
- **Controller logs.** `Hydrating app` (info, with a `reason` field such as `new revision may have changes` or `spec.sourceHydrator differs`), `Skipping hydration` (debug, with reason), `failed to validate hydration app`, `failed to hydrate app`, `no credentials found for repo, continuing without credentials`, and `Skipping hydration since the DRY commit was already hydrated` (debug). Hydration queue logs carry `sourceRepoURL`, `sourceTargetRevision`, `destinationRepoURL` and `destinationBranch`.
- **Commit server logs.** `Successfully handled commit request` or `failed to handle commit request` with the Git output, plus `branch`, `drySHA` and `repo` fields; at debug level, each step (`Checking out sync branch`, `Writing manifests`, `Adding commit note`, `Pushing changes`).
- **Commit server metrics** on port 8087 (`commitserver/metrics/metrics.go`): `argocd_commitserver_commit_pending_request_total`, `argocd_commitserver_commit_request_total` (with success or failure), `argocd_commitserver_commit_request_duration_seconds`, `argocd_commitserver_git_request_total`, `argocd_commitserver_git_request_duration_seconds`, `argocd_commitserver_signing_failure_total`.
- **Git itself.** On the hydrated branch, `git log` shows one commit per manifest-changing dry commit; `git fetch origin refs/notes/hydrator.metadata:refs/notes/hydrator.metadata && git notes --ref=hydrator.metadata show <sha>` shows which dry SHA a hydrated commit (or an unchanged head) attests. `hydrator.metadata` in each path lists the exact commands the repo server ran, and the README explains how to reproduce the render.

## When to use the source hydrator

| Situation | Use | Why |
|---|---|---|
| Reviewers must see rendered changes; auditors need the deployed YAML in Git | Source hydrator | Rendered output is committed, one commit per effective change |
| Production changes must pass a pull request on rendered YAML | Hydrator with `hydrateTo` plus a merge process | Argo CD renders; humans or a promotion tool decide |
| Renders depend on secrets or cluster lookups | Normal rendering with a cluster-side secrets operator, not the hydrator | The hydrator commits whatever it renders and sends no cluster state |
| You already render in CI and push to environment branches | Keep CI, or move to the hydrator to remove pipeline code | The hydrator uses Argo CD's own tool versions and credentials; CI gives you full control of the toolchain |
| A Beta feature is not acceptable in your environment | CI rendering or normal rendering | No compatibility guarantee at v3.6.3 |
| Many teams share one dry repository and one destination branch | Separate destination branches or repositories per team | Groups are atomic: one broken Application blocks the rest |
| Small setup, plain YAML already in Git | Normal directory sources ([[02 - Directories and Jsonnet]]) | Nothing to hydrate |

## Sources

- `argo-cd` `docs/user-guide/source-hydrator.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` (`hydrator.enabled`, `controller.hydration.processors`, `commitserver.*`) at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `SourceHydrator`, `GetSyncSource`, `GetDrySource`, `DeepEquals`, `DrySource`, `SyncSource`, `HydrateTo`, `ApplicationSpec.GetSource`, `ApplicationSpec.GetHydrateToSource`, `SourceHydratorStatus`, `HydrateOperation`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/application_annotations.go` (`argocd.argoproj.io/hydrate`) at v3.6.3
- `argo-cd` `controller/hydrator/hydrator.go`, `ProcessAppHydrateQueueItem`, `getHydrationQueueKey`, `ProcessHydrationQueueItem`, `markAppsHydrating`, `validateApplications`, `hydrate`, `getManifests`, `appNeedsHydration`, `IsRootPath`, at v3.6.3
- `argo-cd` `controller/hydrator_dependencies.go`, `GetRepoObjs`, `GetWriteCredentials`, `RequestAppRefresh`, at v3.6.3
- `argo-cd` `controller/appcontroller.go` (hydration queues, workers, informer handler) at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` (`--commit-server`, `--hydration-processors`, `--hydrator-enabled`) at v3.6.3
- `argo-cd` `commitserver/commit/commit.go`, `CommitHydratedManifests`, `handleCommitRequest`, `initGitClient`, at v3.6.3
- `argo-cd` `commitserver/commit/hydratorhelper.go`, `WriteForPaths`, `writeManifests`, `writeGitAttributes`, `IsHydrated`, `AddNote`, at v3.6.3
- `argo-cd` `commitserver/apiclient/clientset.go`, `commitserver/metrics/metrics.go`, `cmd/argocd-commit-server/commands/argocd_commit_server.go` at v3.6.3
- `argo-cd` `manifests/base/commit-server/argocd-commit-server-network-policy.yaml` at v3.6.3
- `argo-cd` `util/hydrator/hydrator.go` (`GetCommitMetadata`) and `util/hydrator/template.go` (`Render`) at v3.6.3
- `argo-cd` `util/settings/settings.go` (`CommitMessageTemplate`, `DefaultManifestHydrationReadmeTemplate`, `GetCommitAuthorName`) at v3.6.3
- `argo-cd` `util/argo/argo.go` (source hydrator validation of dry and sync repositories) at v3.6.3
- `argo-cd` `util/db/repository.go`, `GetWriteRepository`, `enrichWriteCredsToRepo`, at v3.6.3

## Key takeaways

- The source hydrator (Beta) renders `drySource` with the repo server and has the commit server push plain YAML to a branch; the Application then syncs from `syncSource` like any Git source.
- `hydrateTo` pushes to a staging branch instead, leaving promotion to the sync branch to a pull request or another tool.
- Applications that share dry repository, dry revision, destination repository and destination branch form one atomic group: one commit, one dry SHA, and one invalid member fails them all.
- Rendering for hydration bypasses the manifest cache, sends no cluster version or API list, and strips tracking metadata, so output depends on Git alone; make the render deterministic.
- The commit server rewrites `manifest.yaml` per path, writes metadata and a README only where manifests changed, writes `hydrator.metadata` and `.gitattributes` at the root, never deletes files, and uses git notes to avoid duplicate commits.
- Write credentials come from `repository-write` Secrets and `repo-write-creds` templates; the project's `sourceRepos` decides which repositories an Application may hydrate into, and the Application chooses the branch. Branch protection is the real limit.
- Never hydrate secrets: whatever is rendered is committed.

## Common misconceptions

- **"The hydrator renders on every refresh."** It renders when the dry SHA changes (or the hydrator spec changes, or on a hard request or retry), and once per group, not per Application.
- **"Adding an Application to an existing group hydrates it."** Not until the next dry commit or a hard hydrate; the first Application's last successful dry SHA short-circuits the run.
- **"Hydrated output equals what normal rendering would produce."** No cluster state is sent and tracking metadata is removed; charts that use `.Capabilities` or `lookup` can differ.
- **"The hydrator cleans up directories it no longer owns."** It never deletes files.
- **"The write credential only touches hydrated paths."** It can push to any branch the Application names in any repository the project permits; only the Git server's branch protection limits it.
- **"With `hydrateTo`, Argo CD opens the pull request."** It only pushes the staging branch.
- **"Project-scoped write Secrets always work."** Only when every Application writing to that repository and branch is in the same project.

## Self-check questions

1. Which branch does the commit server push to when `hydrateTo` is set, and which branch does the Application sync from?
2. Three Applications use the same dry repository and `targetRevision: main`, and the same destination repository. Two target `environments/dev`, one targets `environments/prod`. How many hydration groups are there, and what happens if one dev Application points at a repository its project does not permit?
3. Why does the hydrator render the first Application at `targetRevision` and the rest at a SHA?
4. A dry commit only edits a README. What does the commit server do?
5. An ApplicationSet adds a new Application to an existing group. Nothing happens. Why, and what are two ways to trigger hydration?
6. Applications from projects `a` and `b` share a destination branch. Each project has a project-scoped `repository-write` Secret for the repository. What credential is used?
7. Name two reasons the hydrated manifests might differ from what the same chart renders for a normal Application.
8. Who can make Argo CD push to the `main` branch of a hydrated repository, and how do you prevent it?

> [!success]- Answers
> 1. It pushes to `hydrateTo.targetBranch` (repository and path inherited from `syncSource`). The Application syncs from `syncSource.targetBranch`, because `GetSource()` returns `GetSyncSource()`.
> 2. Two groups, because the destination branch is part of the hydration key. In the dev group, `validateApplications` fails the invalid Application with `destination repo ... is not permitted in project`, and the other dev Application fails with `cannot hydrate because application ... has an error`. The prod group is unaffected.
> 3. So that every path in the single commit comes from the same dry commit, even if `main` moves during the run. The first render resolves `main` to a SHA; the others use that SHA.
> 4. It rewrites `manifest.yaml` for each path, finds no change against the Git index, does not commit, and adds a git note recording the new dry SHA on the existing head. The Applications get the existing hydrated SHA.
> 5. The group's first Application already has `lastSuccessfulOperation.drySHA` equal to the current dry SHA, so `hydrate` returns early. Push an empty commit to the dry branch, or hard-hydrate (`argocd app get <app> --hard-refresh`, or the `argocd.argoproj.io/hydrate: hard` annotation).
> 6. Neither scoped Secret. With more than one project in the group, `hydrate` asks for write credentials with an empty project, which only matches unscoped `repository-write` Secrets or `repo-write-creds` templates. Without one, it continues without credentials and the push likely fails.
> 7. The hydrator sends no runtime state, so `.Capabilities` uses the repo server's defaults rather than the destination cluster's version and APIs; and it bypasses the cache, so unpinned dependencies or remote bases may resolve differently. Tracking metadata is also stripped (and added back at sync).
> 8. Anyone who can create or edit an Application in a project whose `sourceRepos` permits that repository can set `syncSource.targetBranch` or `hydrateTo.targetBranch` to `main`. Prevent it on the Git server: the write credential may push only to `environments/*`, with `main` protected; ideally hydrate into a separate repository that only Argo CD writes to.

## Exercises

1. Read `controller/hydrator/hydrator.go` `appNeedsHydration` and write the decision as a flowchart. For each branch, name a real event that leads there.
2. Design the repository and branch layout for four environments (dev, staging, prod-eu, prod-us) and twelve services, choosing between one hydrated repository or several, branch names, `hydrateTo` usage, branch protection rules and project boundaries. Predict how many hydration groups you will have and what one broken Application blocks.
3. Read `commitserver/commit/hydratorhelper.go` `WriteForPaths` and list every file it can create or overwrite, with the condition for each. Compare with the "repository root is never written to" statement in the docs.
4. Take a chart you use that references `.Capabilities.APIVersions` or `lookup`. Predict how its hydrated output differs from normal rendering, and decide how you would make it deterministic.
5. Write a commit message template that puts the dry SHA, the code commit SHA from the `Argocd-reference-commit-sha` trailer, and a `Co-authored-by` line into each hydrated commit, using only the fields `hydrator.GetCommitMetadata` provides.

## What changed in your mental model?

Before: Argo CD reads Git and renders manifests on the fly; Git holds intent, not output. After: with the source hydrator, Argo CD becomes a Git writer too. It renders a dry source once per dry commit and per destination branch, commits plain YAML (with metadata and a README) through a separate commit server, and then syncs from that branch like any other source. Groups of Applications are hydrated atomically, renders are deliberately cluster-independent, nothing is ever deleted, and the security boundary now includes what Argo CD may push, which is decided by project `sourceRepos`, write credentials and, most of all, branch protection on the Git server.

## Can you explain this to a teammate?

A teammate asks why your production Application shows "Hydrated" but the cluster still runs the old version, and why the pull request into `environments/prod` contains a 400-line YAML diff for a two-line values change. In two minutes, explain `drySource`, `hydrateTo` and `syncSource`, what the hydrator committed where, why the diff is large and why that is the point, and what has to happen before production changes.

## Red-team this design

> A platform team enables the source hydrator for all 40 teams. Everything hydrates from one dry monorepo into the same repository, on one branch per environment (`dev`, `staging`, `prod`), with no `hydrateTo`. The write credential is an organisation-wide token with admin rights, stored as a single unscoped `repository-write` Secret. Every AppProject has `sourceRepos: ["*"]`. The dry repository uses the Argo CD Vault Plugin to inject database passwords at render time. Branch protection is off on the monorepo "because Argo CD needs to push". Teams create their own Applications through an ApplicationSet with a Git directory generator.

What can go wrong?

> [!success]- Discussion
> - **Secrets in Git.** The Vault Plugin's output is rendered and committed to the hydrated branches in plain text, readable by anyone with read access, forever in history. Use a cluster-side secrets operator instead.
> - **Push power without limits.** Any team can write an Application with `syncSource.targetBranch: main` (or any branch) and `sourceRepos: ["*"]` lets it point at any repository, so Argo CD will push hydrated files with an admin token into other teams' branches or the dry monorepo's `main`. With branch protection off, nothing stops it.
> - **Admin token.** A leak (or a plugin that sees it) gives full control of the organisation's repositories.
> - **Shared groups.** All 40 teams' Applications for one environment share one hydration key, so one team's invalid Application (bad path, duplicate path, unpermitted repository) blocks hydration for everyone in that environment, and every dry commit to the monorepo re-renders all of them.
> - **No promotion gate.** Without `hydrateTo`, a merge to the dry `main` lands in `prod` immediately with automated sync.
> - **ApplicationSet timing.** New directories create Applications that will not hydrate until the next dry commit.
> - **Fix:** no secrets in renders; per-team (or per-domain) destination branches or repositories so groups stay small; `hydrateTo` with reviewed promotion for production; write credentials per destination with push rights only to `environments/*`, branch protection on everything else; explicit `sourceRepos` per project; consider a separate hydrated repository written only by Argo CD.

## Common interview and system-design question

*"How would you implement the rendered manifests pattern with Argo CD, and what are the risks?"* A strong answer describes the source hydrator (dry source rendered by the repo server, commit server pushing to an environment branch, Application syncing from it), uses `hydrateTo` with pull requests for gated environments, and explains grouping and atomicity, git-note deduplication and the no-delete behaviour. It covers determinism (pinned charts and bases, no cluster lookups, no runtime state), keeps secrets out of renders, and treats push access as a new attack surface: separate write credentials scoped to hydrated branches, branch protection, explicit project `sourceRepos`, and the commit server's NetworkPolicy. Strong candidates compare it with CI-based rendering (more control over tools, more pipeline code) and note that the feature is Beta at v3.6.3.

## What to build next

Read [[08 - The Commit Server]] for the component that does the pushing, then [[06 - Environments and Promotion Models]] and [[02 - Environment Promotion Patterns]] to place `hydrateTo` among the promotion designs. Next in this book is the sync, diff and health sub-module, starting with [[02 Argo CD/03 Sync, Diff and Health/_landing]]. If you have a test instance, hydrate one small Application into a scratch repository and read the resulting `hydrator.metadata`, README and git notes.

**Next:** [[02 Argo CD/03 Sync, Diff and Health/_landing]]
