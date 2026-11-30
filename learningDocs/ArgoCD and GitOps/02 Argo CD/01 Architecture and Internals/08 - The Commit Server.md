#argocd #argocd-core #manifests #supply-chain

# The commit server

> [!abstract] What you will learn
> - Why Argo CD has a component that writes to Git, and why it is a separate process rather than part of the controller or the repo server.
> - The commit server's whole API: one gRPC method, its request fields, and what the controller puts in them.
> - Exactly what happens inside one commit request, step by step: fresh clone, sync and target branches, writing `manifest.yaml`, `hydrator.metadata` and `README.md`, the no-change short cut, the git note, signing and push.
> - How it is deployed: which manifests include it, its ports, its missing Kubernetes token, its NetworkPolicy, and the configuration keys it reads.
> - The trust model: where push credentials come from, what travels over the wire, and what the GPG signing feature (Alpha) does and does not prove.
> - How to observe and debug it with its metrics, logs and health endpoints.

## The problem

Argo CD's normal loop only reads Git: the repo server renders manifests in memory and the controller applies them. Nobody ever sees the exact YAML that reached the cluster unless they reproduce the render. The *rendered manifest pattern* fixes that by committing the rendered ("hydrated") manifests to a Git branch and syncing from that branch, so every change to the cluster is a reviewable diff of plain YAML. Argo CD implements the pattern as the Source Hydrator, which `docs/operator-manual/feature-maturity.md` marks **Beta** (introduced in v2.14.0).

Writing to Git needs push credentials, a working copy, commit identity, conflict handling and, optionally, a signing key. Putting that in the controller would give the process that already holds cluster-admin credentials a Git working copy and push rights too; putting it in the repo server would give the component that executes untrusted Helm and plugin code the ability to push. Argo CD instead adds a small, single-purpose process, `argocd-commit-server`. This chapter covers that component. What triggers hydration, how `spec.sourceHydrator` is configured and how promotion works on top of it are in [[09 - The Source Hydrator]]; the overall architecture is in [[01 - Argo CD Architecture Overview]].

## Where it sits

```mermaid
flowchart LR
    C["application-controller: hydration queue"] -->|"GetRepoObjs for the dry source"| RS["argocd-repo-server"]
    RS -->|"fetch dry commit, render"| G[("Git server")]
    C -->|"reads repository-write Secret"| K["Kubernetes API"]
    C -->|"gRPC :8086 CommitHydratedManifests, repo + credentials + manifests"| CS["argocd-commit-server"]
    CS -->|"fetch, commit, push branch and notes"| G
    C -->|"later: sync from the hydrated branch"| RS
```

The controller is the only client. It renders the dry source through the repo server, collects the rendered objects of every application that shares the same destination branch, fetches write credentials from Kubernetes, and sends everything to the commit server in one request. The commit server has no Kubernetes token, no Redis connection and no persistent disk. It is stateless: each request clones, commits, pushes and deletes its working copy.

| Property | Value at v3.6.3 | Source |
|---|---|---|
| Binary | `argocd` invoked as `argocd-commit-server` | `cmd/main.go`, `common.CommandCommitServer` |
| gRPC port | 8086 (`--port`, `common.DefaultPortCommitServer`) | `cmd/argocd-commit-server/commands/argocd_commit_server.go` |
| Metrics and health port | 8087 (`--metrics-port`) | Same |
| Address the controller dials | `commit.server` in `argocd-cmd-params-cm`, default `argocd-commit-server:8086` | `common.DefaultCommitServerAddr` |
| Kubernetes token | None (`automountServiceAccountToken: false`, no Role) | `manifests/base/commit-server/argocd-commit-server-deployment.yaml` |
| Replicas | 1 (no `replicas` field), also in the HA hydrator manifest | `manifests/ha/install-with-hydrator.yaml` |
| Included in | Only the `*-with-hydrator` manifests | `manifests/install-with-hydrator.yaml` and siblings |

## The API: one method

`commitserver/commit/commit.proto` defines `service CommitService` with a single RPC, `CommitHydratedManifests`. The request carries everything the commit server needs, because it has no other source of information:

| Field | Meaning | What the controller sends (`controller/hydrator/hydrator.go`) |
|---|---|---|
| `repo` | A full `Repository` object: URL and credentials | The `repository-write` Secret for the destination URL, looked up per project when all applications share one project, otherwise globally (`GetWriteCredentials` → `db.GetWriteRepository`). If none exists, a bare URL and the warning `no credentials found for repo, continuing without credentials` |
| `syncBranch` | The branch Argo CD syncs from | `spec.sourceHydrator.syncSource.targetBranch` |
| `targetBranch` | The branch to commit to | `hydrateTo.targetBranch` if set, else the sync branch (`ApplicationSpec.GetHydrateToSource`) |
| `drySha` | The dry (unrendered) commit that was rendered | The resolved dry revision |
| `commitMessage` | Message for the hydrated commit | Rendered from `sourceHydrator.commitMessageTemplate` in `argocd-cm`, or the built-in `settings.CommitMessageTemplate` |
| `paths` | Per application: output path, rendered manifests as JSON, and the commands that rendered them | One `PathDetails` per application |
| `dryCommitMetadata` | Author, date, message and references of the dry commit | From the repo server's revision metadata |
| `authorName`, `authorEmail` | Commit identity | `commit.author.name` and `commit.author.email` in `argocd-cm`; empty means `Argo CD` and `argo-cd@example.com` |
| `readmeMessage` | A Go template for each path's `README.md` | `sourceHydrator.readmeMessageTemplate` in `argocd-cm`, or `settings.DefaultManifestHydrationReadmeTemplate` |

The response has one field, `hydratedSha`, which the controller records in the Application's `status.sourceHydrator`.

## One commit request, step by step

```mermaid
sequenceDiagram
    participant Ctl as application-controller
    participant CS as argocd-commit-server
    participant Git as git.example.com
    Ctl->>CS: CommitHydratedManifests(repo, syncBranch, targetBranch, drySha, paths)
    Note over CS: lock repo URL + target branch (per replica)
    CS->>Git: git init, fetch origin --tags --force --prune (fresh temp dir)
    CS->>CS: checkout sync branch (create orphan + empty commit if missing)
    CS->>CS: checkout target branch (create from sync branch if missing)
    CS->>Git: fetch note refs/notes/hydrator.metadata for the branch head
    alt note already records this drySha
        CS-->>Ctl: hydratedSha = current head
    else
        CS->>CS: write manifest.yaml per path, compare with the index
        alt no manifest changed
            CS->>Git: push note (drySha) on current head
            CS-->>Ctl: hydratedSha = current head
        else
            CS->>CS: git add, commit (signed if a key is configured), verify signature
            CS->>Git: push target branch
            CS->>Git: push note (drySha) on new commit
            CS-->>Ctl: hydratedSha = new commit
        end
    end
```

The method is `Service.CommitHydratedManifests` in `commitserver/commit/commit.go`, a thin wrapper that records metrics around `handleCommitRequest`. In order:

1. **Validate.** `repo`, `repo.repo`, `targetBranch` and `syncBranch` must be non-empty.
2. **Lock.** A per-process key lock on `repo URL + NUL + target branch` serialises requests for the same branch, so two requests do not clone the same base and race on the push. The comment is explicit that this is per replica only; across replicas, safety relies on Git rejecting non-fast-forward pushes.
3. **Fresh clone.** `initGitClient` creates `/tmp/_commit-service/<random UUID>`, builds a Git client from the request's `Repository` (credentials, proxy, insecure flag, LFS), runs `git init` and a full `git fetch origin --tags --force --prune` (no depth limit), and sets the author. There is no clone reuse between requests: every request downloads the repository again, and the directory is removed when the request ends.
4. **Sync branch.** `CheckoutOrOrphan`: if the sync branch does not exist, create it with `git switch --orphan`, make an empty commit `Initial commit for <branch>` and push it.
5. **Target branch.** `CheckoutOrNew`: if the target branch does not exist, create it from the sync branch with `git checkout -b`.
6. **Already hydrated?** `IsHydrated` reads the git note in namespace `hydrator.metadata` (ref `refs/notes/hydrator.metadata`) on the current head. If the note's `drySha` equals the request's, return the current head without writing anything.
7. **Write files.** `WriteForPaths` (`commitserver/commit/hydratorhelper.go`), confined to the clone with `os.OpenRoot`:
   - a root-level `hydrator.metadata` (JSON: repo URL, dry SHA, author, date, subject, body, references of the dry commit) and a `.gitattributes` that marks `**/README.md` and `**/hydrator.metadata` as `linguist-generated`;
   - for each path, `manifest.yaml`, truncated and rewritten with every manifest as a YAML document in the order received;
   - then `HasFileChanged` compares that `manifest.yaml` with the Git index. Only if it changed does the server also write the path's `hydrator.metadata` (commands, dry SHA, repo URL) and render `README.md` from the README template.
8. **No change.** If no path's `manifest.yaml` changed, add the note to the current head and return it. No commit is created.
9. **Commit.** `git add .` and `git commit -m <message>`, signed when a signing key is configured.
10. **Verify signature** (only with signing). `CommitSignatureStatus` runs `git log -1 --pretty=format:%G?:%GK <sha>`; the status must be `G` (good) or `U` (good, unknown trust) and the key must be the configured key or one of its subkeys (`MatchesSigningKey`). Otherwise the request fails and nothing is pushed.
11. **Push** the target branch (`git push origin <branch>`, no force).
12. **Note.** `AddAndPushNote` fetches the remote notes ref, adds the note with `git notes --ref=hydrator.metadata add -f`, and pushes the notes ref without force, retrying with exponential backoff (50 ms initial, 1 s maximum interval) when the push error looks retryable, so concurrent writers merge rather than overwrite.

Three consequences are worth remembering (the resulting branch layout, seen from the hydrator side, is drawn in [[09 - The Source Hydrator]]):

- **Files are never deleted.** Nothing in `WriteForPaths` removes files or directories that are not in the request. The user guide states the same from the user's side: stale files in an output path, the old directory after a path change, and the output of a deleted application all stay until someone removes them. Resources removed from the dry source still disappear from the cluster, because `manifest.yaml` is rewritten in full and a pruning sync removes them.
- **The repository root is written.** `docs/user-guide/source-hydrator.md` says "The repository root is never written to". At v3.6.3 that holds for manifests (the controller rejects a root output path), but `WriteForPaths` writes the root `hydrator.metadata` and `.gitattributes` on every hydration that reaches step 7, so a hand-maintained `.gitattributes` on a hydrated branch is overwritten.
- **Hydration is idempotent per dry commit.** Re-sending the same `drySha` either hits the note short cut or produces no manifest change, so retries after a timeout do not create duplicate commits.

### The README template sandbox

`README.md` is rendered with Go's `text/template` and the Sprig function library. `hydratorhelper.go`'s `init` deletes `env`, `expandenv` and `getHostByName` from the function map, with the comment "Avoid allowing the user to learn things about the environment". The template comes from `argocd-cm`, so only people who can edit `argocd-cm` control it.

## Deployment and configuration

`manifests/base/commit-server/` contains the ServiceAccount, Service (`server` 8086, `metrics` 8087), Deployment and NetworkPolicy. The `*-with-hydrator` manifest variants (`install`, `namespace-install`, `core-install`, and their `ha/` counterparts) add exactly these objects plus `hydrator.enabled: "true"` in `argocd-cmd-params-cm`. Enabling the feature on an existing install therefore means adding the commit server and setting `hydrator.enabled`, then restarting the controller and API server, as `docs/user-guide/source-hydrator.md` instructs.

The Deployment runs with `readOnlyRootFilesystem: true`, all capabilities dropped and a `RuntimeDefault` seccomp profile, and mounts:

| Mount | From | Purpose |
|---|---|---|
| `/app/config/ssh` | ConfigMap `argocd-ssh-known-hosts-cm` | SSH host keys for `git@` URLs |
| `/app/config/tls` | ConfigMap `argocd-tls-certs-cm` | Custom CA certificates for HTTPS Git servers |
| `/app/config/gpg/keys` | `emptyDir` | GnuPG home, used when signing |
| `/app/config/gpg/signing` | Secret `argocd-commit-server-gpg-signing-key`, optional | The signing key and passphrase |
| `/tmp` | `emptyDir` | Clones under `/tmp/_commit-service` and the askpass socket `/tmp/commit-server-ask-pass.sock` |

Git asks for credentials through the same askpass mechanism the repo server uses ([[01 - Argo CD Architecture Overview]]): the commit server runs an askpass server on `/tmp/commit-server-ask-pass.sock` (`util/askpass/common.go`, `CommitServerSocketPath`), so credentials never appear on Git's command line.

Its `argocd-cmd-params-cm` keys (`docs/operator-manual/argocd-cmd-params-cm.yaml`):

| Key | Default | Effect |
|---|---|---|
| `commitserver.listen.address` | `0.0.0.0` | gRPC listen address |
| `commitserver.metrics.listen.address` | `0.0.0.0` | Metrics and health listen address |
| `commitserver.log.format`, `commitserver.log.level` | `json`, `info` | Logging |
| `commitserver.grpc.enable.txt.service.config` | `false` | gRPC DNS TXT service config |
| `commitserver.signing.key.path` | empty | Path to an ASCII-armoured GPG private key. Setting it turns signing on |
| `commitserver.signing.key.passphrase.file` | empty | Path to the key's passphrase, only for protected keys |

On the controller side: `commit.server` (address), `hydrator.enabled` (`ARGOCD_HYDRATOR_ENABLED`), and `controller.hydration.processors` (default 5, the number of concurrent hydration workers). The commit server accepts gRPC messages up to `ARGOCD_GRPC_MAX_SIZE_MB` (default 100 MB, `commitserver/apiclient/clientset.go`, `MaxGRPCMessageSize`); all manifests for one destination branch travel in one message.

## Trust model

| Question | Answer at v3.6.3 |
|---|---|
| Where do push credentials live? | In Kubernetes Secrets labelled `argocd.argoproj.io/secret-type: repository-write` (or write credential templates). The controller reads them and sends them inside each request. The commit server stores nothing |
| Why separate read and write Secrets? | The user guide: "Argo CD requires different secrets for pushing and pulling to provide better isolation". The repo server, which runs rendering tools, never receives write credentials |
| Who can call the commit server? | Anyone who can reach port 8086. The gRPC server registers no authentication (`commitserver/server.go`, `CreateGRPC`). The shipped `argocd-commit-server-network-policy` admits 8086 only from pods labelled `app.kubernetes.io/name: argocd-application-controller`, and 8087 from any namespace |
| Is the connection encrypted? | No. The controller dials with `insecure.NewCredentials()` (`commitserver/apiclient/clientset.go`, `NewConnection`) and the server is created without TLS credentials. The Deployment declares an optional `argocd-commit-server-tls` Secret volume but mounts it nowhere. Credentials and manifests therefore cross the pod network in plain text; an enforcing NetworkPolicy, and a service mesh with mutual TLS if your threat model needs it, are the protections |
| What can the commit server write? | Whatever the credentials in the request allow, on the branches the request names. Scope the `repository-write` credentials to the hydrated repositories and, where your Git server supports it, protect the dry branches from that identity |

> [!danger] The NetworkPolicy is the access control
> As with the repo server, "can open a TCP connection to `argocd-commit-server:8086`" is a privilege. Keep the shipped NetworkPolicy, make sure your CNI enforces it, and do not add other clients to it.

### Signing hydrated commits (Alpha)

The user guide labels signing **Alpha (since v3.6)**. It is enabled solely by setting `commitserver.signing.key.path`; `validateSigningFlags` rejects a passphrase file without a key, and `setupSigningKey` initialises GnuPG, writes a `gpg-agent.conf`, imports the key, presets the passphrase in `gpg-agent` for protected keys, and aborts startup on any error. The startup log line is `Hydrated commit signing enabled` with `keyID`, `fingerprint` and `gnupgHome`. After that, every commit is signed with `git -c user.signingkey=<id> -c commit.gpgsign=true commit` and verified locally before push; there is no unsigned fallback.

What signing gives you: a Git-native statement that a hydrated commit was produced by a holder of the commit server's key, which a project's `sourceIntegrity` policy can require when Argo CD syncs the hydrated branch. What it does not give you: proof that the content matches the dry commit (the commit server signs whatever its caller sends, which is why restricting callers to the controller matters), and per-project keys (the user guide notes the key is "single, cluster-wide"). Verification of the dry source before rendering is a separate feature, signature verification of the dry revision, labelled **Alpha (since v3.5)** in the same guide. Supply-chain design around both is in [[02 - Supply Chain and Source Integrity]].

## Example

An illustrative setup for a commit server that pushes signed hydrated commits to `https://git.example.com/platform/deployments.git` and a project that refuses to sync unsigned hydrated commits. The push Secret, signing key Secret and the public key are shown for completeness; in practice they come from a secret store, not from Git.

```yaml
# Push credentials: only the commit server ever uses these, and only via the controller.
apiVersion: v1
kind: Secret
metadata:
  name: deployments-push
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository-write
type: Opaque
stringData:
  url: https://git.example.com/platform/deployments.git
  type: git
  username: argocd-hydrator
  password: "<token with write access to the deployments repository only>"
---
# Signing key (Alpha). The Deployment mounts this Secret at /app/config/gpg/signing.
apiVersion: v1
kind: Secret
metadata:
  name: argocd-commit-server-gpg-signing-key
  namespace: argocd
type: Opaque
stringData:
  signingKey: |
    -----BEGIN PGP PRIVATE KEY BLOCK-----
    ...
    -----END PGP PRIVATE KEY BLOCK-----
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
  hydrator.enabled: "true"
  commit.server: "argocd-commit-server:8086"
  commitserver.signing.key.path: "/app/config/gpg/signing/signingKey"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  commit.author.name: "Argo CD Hydrator"
  commit.author.email: "argocd-hydrator@example.com"
---
# Trust the signing key's public half (keyed by key ID) and require it on the hydrated repository.
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-gpg-keys-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-gpg-keys-cm
    app.kubernetes.io/part-of: argocd
data:
  D56C4FCA57A46444: |
    -----BEGIN PGP PUBLIC KEY BLOCK-----
    ...
    -----END PGP PUBLIC KEY BLOCK-----
---
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-a
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/platform/config.git
    - https://git.example.com/platform/deployments.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: team-a
  sourceIntegrity:
    git:
      policies:
        - repos:
            - url: "https://git.example.com/platform/deployments.git"
          gpg:
            mode: "strict"
            keys:
              - "D56C4FCA57A46444"
```

> [!info] Built from
> `docs/user-guide/source-hydrator.md` (push and pull Secrets, "Signing Hydrated Commits" including the `argocd-gpg-keys-cm` and `sourceIntegrity` snippets and the example key ID), `docs/operator-manual/argocd-cmd-params-cm.yaml` (`commitserver.*`, `commit.server`, `hydrator.enabled`), `util/settings/settings.go` (`commit.author.name`, `commit.author.email`) and `manifests/base/commit-server/argocd-commit-server-deployment.yaml` (mount path) at v3.6.3. `mode: "strict"` assumes the branch was signed from its first hydrated commit; the guide recommends `head` for a branch that already has unsigned history. The Application side (`spec.sourceHydrator`) is in [[09 - The Source Hydrator]].

## Under the hood

The startup path, `cmd/argocd-commit-server/commands/argocd_commit_server.go`, `NewCommand`:

1. Log `Argo CD Commit Server is starting` with version, commit, build date and port (`common.Version.LogStartupInfo`), and set log format and level.
2. Start the Prometheus handler on `--metrics-address:--metrics-port` (`/metrics`), and the askpass server on `/tmp/commit-server-ask-pass.sock`.
3. Validate and, if configured, set up signing (`validateSigningFlags`, `setupSigningKey` → `sourceintegrity.InitializeGnuPG`, `gpgsign.WriteAgentConfig`, `gpgsign.ImportSigningKey`, `gpgsign.PresetSigningPassphrase`). The key bytes are cleared from memory after import.
4. `commitserver.NewServer(askPassServer, metricsServer, signingConfig)` builds `commit.Service` with a `RepoClientFactory` (`commitserver/commit/repo_client_factory.go`) that creates `git.NewClientExt` clients wired to Git metrics event handlers (`commitserver/metrics/githandlers.go`).
5. `CreateGRPC` creates a gRPC server with `MaxRecvMsgSize(MaxGRPCMessageSize)` and registers the version service, `CommitService` and the standard gRPC health service.
6. Register `/healthz`: without parameters it returns OK; with `?full=true` it dials its own gRPC port and calls the health service, which is what the liveness probe uses (`/healthz?full=true`, every 30 s, 3 failures). Readiness uses plain `/healthz`.
7. `grpc.Serve`; on context cancellation, `GracefulStop`.

The request path is the twelve steps above: `CommitHydratedManifests` → `handleCommitRequest` → `initGitClient` → `CheckoutOrOrphan` / `CheckoutOrNew` (`util/git/client.go`) → `IsHydrated` → `WriteForPaths` → `AddNote` or `Commit` → `CommitSignatureStatus` → `Push` → `AddNote`. The controller side (`controller/hydrator/hydrator.go`, the function that assembles `manifestsRequest`) skips the call entirely when the first application's `status.sourceHydrator.lastSuccessfulOperation.drySHA` already equals the target dry revision, and checks the project's source integrity result for each application before building `PathDetails`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Applications with `spec.sourceHydrator` never get a hydrated SHA, nothing in the commit server log | Commit server not installed (plain `install.yaml`) or `hydrator.enabled` not `"true"` on the controller | Use the `*-with-hydrator` manifests or add the commit server and set `hydrator.enabled`, then restart controller and API server |
| Controller reports `failed to commit hydrated manifests: ... connection refused` or a timeout | Commit server down, `commit.server` wrong, or the NetworkPolicy does not admit a relabelled controller | Check the Deployment, Service and the `app.kubernetes.io/name` label on the controller pods |
| `failed to init git client: failed to clone repo` | Missing or wrong `repository-write` credentials (the controller falls back to no credentials with a warning), unknown SSH host key, or a custom CA missing from `argocd-tls-certs-cm` | Add a write Secret for the exact destination URL; add host keys or CA certificates |
| `failed to push` with a non-fast-forward rejection | Someone else (another replica, a human, a bot) pushed to the target branch between fetch and push | The next hydration refetches and succeeds. Do not let humans commit to hydrated branches |
| Commit server fails at startup with `failed to import signing key` or `signing-key-passphrase-file is set but signing-key-path is empty` | Bad key file, wrong passphrase, or a passphrase without a key | Fix the Secret or the `commitserver.signing.*` keys. Startup refuses rather than falling back to unsigned commits |
| `argocd_commitserver_signing_failure_total` rising, nothing pushed | Signing enabled but `git commit -S` fails (`reason="commit"`), the signature cannot be read (`verify`), is bad (`bad_status`) or comes from another key (`wrong_key`) | Check the key, its subkeys and expiry; see the log line `hydrated commit signature status ... is not acceptable` or `hydrated commit signed by key ...` |
| Sync of the hydrated branch fails source integrity after enabling signing | Older unsigned hydrated commits with `mode: strict`, or a merge commit by a promotion tool signed by another key | Use `mode: head`, or trust the merger's key as the user guide describes |
| Old directories accumulate on the hydrated branch | The commit server never deletes paths | Remove them with a normal commit; plan cleanup when renaming or deleting applications |
| Hydration of a very large set of applications fails with a gRPC resource-exhausted error | One request carries all manifests for a destination branch and exceeds `ARGOCD_GRPC_MAX_SIZE_MB` (100 MB) | Split applications across more destination branches, or raise the limit on both sides |
| Hydration is slow for a big repository | Every request does a full fetch into a fresh directory | Keep hydrated repositories small and separate from large dry repositories (`syncSource.repoURL`) |

## Debugging

- **Is it there and healthy?** `kubectl -n argocd get deploy argocd-commit-server` and the endpoints `:8087/healthz` and `:8087/healthz?full=true`.
- **Logs.** Each request logs `Successfully handled commit request` or `failed to handle commit request` with fields `branch`, `drySHA`, `repo` and, on failure, `output` (the Git command output). With `commitserver.log.level: debug` you also see each step (`Checking out sync branch ...`, `this dry sha ... is already hydrated`, `Writing manifests`, `Pushing changes`, `Adding commit note`).
- **Metrics on port 8087** (`commitserver/metrics/metrics.go`): `argocd_commitserver_commit_pending_request_total{repo}` (in flight), `argocd_commitserver_commit_request_total{repo,response_type}` and `argocd_commitserver_commit_request_duration_seconds{repo,response_type}` (`success` or `failure`), `argocd_commitserver_git_request_total{repo,request_type}` and `argocd_commitserver_git_request_duration_seconds` (`fetch`, `ls-remote`, `push`), and `argocd_commitserver_signing_failure_total{repo,reason}`. See [[03 - Argo CD Metrics and Alerting]].
- **What did it write?** On the hydrated branch, read `hydrator.metadata` at the root and in each path, and the note: `git fetch origin refs/notes/hydrator.metadata:refs/notes/hydrator.metadata && git notes --ref=hydrator.metadata show <hydrated sha>` returns `{"drySha":"..."}`.
- **Signature.** `git log -1 --pretty=format:%G?:%GK <hydrated sha>` with the public key imported reproduces the commit server's own check.
- **Controller side.** The Application's `status.sourceHydrator` shows the current and last successful hydration operation with dry and hydrated SHAs; [[09 - The Source Hydrator]] covers the controller's hydration queue and conditions.

## When to use the commit server

| Situation | Choose | Not |
|---|---|---|
| You want reviewable, rendered YAML in Git with Argo CD doing the rendering | Source Hydrator with the commit server (Beta) | A CI job that renders and pushes, unless you already have one you trust |
| Rendering is done in CI already | Keep CI rendering and point Argo CD at the rendered branch | Running both: two writers on one branch |
| Strict separation between "can deploy" and "can write Git" | Commit server with narrowly scoped `repository-write` credentials | Giving the repo server or humans the same push token |
| You need proof of who rendered a commit | Signing (Alpha) plus `sourceIntegrity` on the hydrated repository | Assuming the default unsigned commits prove anything |
| Production on a release line with strict compatibility needs | Wait or pin carefully: Beta and Alpha features may change | Depending on Alpha signing without a rollback plan |

## Sources

- `argo-cd` `commitserver/server.go`, `NewServer`, `CreateGRPC`, at v3.6.3
- `argo-cd` `commitserver/commit/commit.proto`, `CommitService`, `CommitHydratedManifestsRequest`, `PathDetails`, at v3.6.3
- `argo-cd` `commitserver/commit/commit.go`: `CommitHydratedManifests`, `handleCommitRequest`, `initGitClient`, at v3.6.3
- `argo-cd` `commitserver/commit/hydratorhelper.go`: `WriteForPaths`, `writeManifests`, `writeReadme`, `writeGitAttributes`, `IsHydrated`, `AddNote`, at v3.6.3
- `argo-cd` `commitserver/commit/repo_client_factory.go`; `commitserver/apiclient/clientset.go` (`NewConnection`, `MaxGRPCMessageSize`); `commitserver/metrics/metrics.go`, `githandlers.go`, at v3.6.3
- `argo-cd` `cmd/argocd-commit-server/commands/argocd_commit_server.go`: `NewCommand`, `validateSigningFlags`, `setupSigningKey`, at v3.6.3
- `argo-cd` `util/git/client.go`: `fetch`, `CheckoutOrOrphan`, `CheckoutOrNew`, `Commit`, `Push`, `CommitSignatureStatus`, `AddAndPushNote`, at v3.6.3
- `argo-cd` `util/askpass/common.go`, `CommitServerSocketPath`; `util/hydrator/hydrator.go`, `HydratorCommitMetadata`, at v3.6.3
- `argo-cd` `controller/hydrator/hydrator.go` (request assembly), `controller/hydrator_dependencies.go`, `util/db/repository.go` (`GetWriteRepository`), `util/settings/settings.go` (`CommitMessageTemplate`, `DefaultManifestHydrationReadmeTemplate`, `commit.author.*`, `sourceHydrator.*` keys), `pkg/apis/application/v1alpha1/types.go` (`GetHydrateToSource`), at v3.6.3
- `argo-cd` `manifests/base/commit-server/*`, `manifests/install-with-hydrator.yaml`, `manifests/ha/install-with-hydrator.yaml`, at v3.6.3
- `argo-cd` `docs/user-guide/source-hydrator.md` (enabling, push secrets, output paths, git notes, signature verification, signing), at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` and `docs/operator-manual/feature-maturity.md`, at v3.6.3

## Key takeaways

- The commit server is the only Argo CD component that writes to Git. It exists so that neither the cluster-admin controller nor the code-executing repo server needs push rights.
- It has one gRPC method, no Kubernetes token, no Redis and no persistent disk. The controller sends the repository, write credentials, branches, dry SHA, message, author and all rendered manifests in one request.
- Each request does a full fresh fetch, checks out or creates the sync and target branches, writes `manifest.yaml`, `hydrator.metadata` and `README.md` per path, and commits only if a `manifest.yaml` changed.
- A git note in `refs/notes/hydrator.metadata` records the dry SHA, making hydration idempotent per dry commit even when nothing changed.
- It never deletes files. Stale output paths stay until someone removes them.
- It authenticates nobody and uses no TLS: the shipped NetworkPolicy (controller only) is the access control.
- Optional GPG signing (Alpha) signs and locally verifies every commit, with no unsigned fallback, using one cluster-wide key.

## Common misconceptions

- **"The commit server renders manifests."** The repo server renders; the commit server only writes what it is sent.
- **"It holds the Git push credentials."** The controller holds access to them (Kubernetes Secrets) and sends them per request; the commit server keeps nothing.
- **"Removing an application removes its directory from the hydrated branch."** Nothing is ever deleted by the commit server.
- **"Signed hydrated commits prove the manifests match the dry commit."** They prove the commit server's key signed them. The commit server signs whatever its caller sends.
- **"Two commit server replicas are safe because of the branch lock."** The lock is per process; across replicas, Git's non-fast-forward rejection is what prevents lost updates.
- **"If manifests did not change, nothing is written to Git."** The note recording the dry SHA is still pushed.

## Self-check questions

1. Why is writing to Git a separate process instead of a function of the controller or the repo server?
2. List the fields of `CommitHydratedManifestsRequest` that the commit server could not obtain any other way, and explain why.
3. A dry commit changes only a comment in a Helm values file, producing identical rendered YAML. What does the commit server push, and what does it return?
4. An application's `syncSource.path` changes from `apps/a` to `apps/team-a`. What happens to `apps/a` on the hydrated branch, and why?
5. Signing is configured, but a push never happens and `argocd_commitserver_signing_failure_total{reason="wrong_key"}` increases. What does that mean?
6. What protects the push credentials in transit between the controller and the commit server at v3.6.3?

> [!success]- Answers
> 1. The controller already has cluster-wide Kubernetes privileges and the repo server executes untrusted rendering code. Adding push rights to either would concentrate two dangerous capabilities in one process. A separate process with no Kubernetes token, receiving credentials per request and reachable only from the controller, keeps them apart.
> 2. `repo` (with credentials, because it has no Kubernetes access to read Secrets), `paths` (the rendered manifests, because it does not render), `dryCommitMetadata` (because it does not fetch the dry repository's metadata itself), `commitMessage`, `readmeMessage`, `authorName` and `authorEmail` (because it does not read `argocd-cm`). The branches and dry SHA come from the Application spec and status, which it also cannot read.
> 3. If the note on the head already records this dry SHA, nothing at all. Otherwise `manifest.yaml` is rewritten, `HasFileChanged` reports no change for every path, no commit is created, the note with the new dry SHA is added to the current head and pushed, and the current head SHA is returned as `hydratedSha`.
> 4. It stays. `WriteForPaths` only writes the paths in the request and never deletes anything. The user guide documents this as intentional, to avoid deleting files such as CI configuration. Someone must remove the old directory with a normal commit.
> 5. The commit was signed, but `CommitSignatureStatus` reported a key ID that is neither the configured key nor one of its subkeys (`MatchesSigningKey` failed). The commit server refuses to push it. Check which key is in the mounted Secret and whether GnuPG picked a different secret key.
> 6. Only the network: the client uses insecure transport credentials and the server has no TLS, so the protection is the NetworkPolicy that admits only controller pods (if the CNI enforces it), optionally a service mesh with mutual TLS.

## Exercises

1. Read `commitserver/commit/hydratorhelper.go` and write the exact directory tree a hydrated branch has after hydrating two applications with paths `env/dev/app-a` and `env/dev/app-b`, including every metadata file.
2. Design the Git permissions for a hydrated repository so that the commit server's token can push to `environments/*` branches but not to `main`, and decide which branches humans may push to. Explain how your design interacts with the non-fast-forward behaviour in step 11.
3. Read `AddAndPushNote` in `util/git/client.go` and predict what happens when two commit server replicas add notes for different commits at the same time. Which error makes the push retryable?
4. Write a threat-model paragraph for "an attacker gets a shell in a pod in the Argo CD namespace" focusing only on the commit server: what can they reach, what do they need in addition, and which controls stop them.

## What changed in your mental model?

Before: Argo CD only reads Git, and the Source Hydrator is "the controller pushing YAML". After: the controller orchestrates, the repo server renders, and a separate, token-less, stateless commit server performs the Git write with credentials it receives per request. It clones from scratch every time, records its work in a git note so retries are harmless, never deletes, and trusts its network instead of its callers. Signing adds provenance for the commit server's key, not for the content.

## Can you explain this to a teammate?

A teammate asks why your Argo CD now has a "commit server" pod and whether it is safe to scale it to three replicas. In two minutes, explain what it does, why it has no Kubernetes access, how the per-branch lock and Git's push rejection interact across replicas, and what you would check before scaling.

## Red-team this design

> To speed up hydration, a team patches the commit server Deployment to mount a persistent volume and reuse clones, gives it a ServiceAccount that can read `repository-write` Secrets so the controller does not have to send credentials, removes the NetworkPolicy because "the commit server only pushes to our own Git", and uses a single organisation-wide Git token with admin rights on every repository as the `repository-write` credential. Signing is enabled and the project trusts the commit server's key with `mode: strict`.

What can go wrong?

> [!success]- Discussion
> - **No NetworkPolicy:** any pod in the cluster can call `CommitHydratedManifests`, which has no authentication. With the new ServiceAccount the commit server no longer even needs credentials in the request, so any caller can push arbitrary content to any repository the token reaches.
> - **Org-wide admin token:** the blast radius of a compromised commit server, or of any caller, is every repository, including dry sources, CI configuration and branch protections.
> - **Persistent clones:** reused working copies can carry state between requests and between repositories; a corrupted or poisoned clone affects later hydrations, and the volume now holds data an attacker can read.
> - **Kubernetes access:** the commit server gains a token where it previously had none, adding a new path to read every write credential.
> - **Better:** keep the shipped design (no token, credentials per request, NetworkPolicy enforced), scope write tokens per hydrated repository and branch, protect dry branches from that identity, and accept the fetch cost or keep hydrated repositories small.

## Common interview and system-design question

*"How would you let a GitOps controller commit rendered manifests to Git without turning it into a single point of total compromise?"* A strong answer separates rendering (sandboxed, no write credentials), orchestration (has cluster credentials, reads write credentials), and writing (a minimal service with no cluster access that receives scoped credentials per request), connected over an authenticated or at least network-restricted channel. It covers idempotency per source commit (Argo CD uses a git note with the dry SHA), concurrency (per-branch locks plus Git's non-fast-forward rejection), never deleting user files, scoped and separate read and write credentials, and provenance (signing hydrated commits and verifying them at sync, while recognising that the signer signs whatever it is asked to). Mentioning that Argo CD's commit server has no TLS or authentication at v3.6.3, so the NetworkPolicy must be enforced, shows real familiarity.

## What to build next

Do exercise 2 and turn it into your organisation's branch-protection policy for hydrated repositories. Then read [[09 - The Source Hydrator]] for the controller side of hydration, and [[09 - Configuration Surfaces]] for every ConfigMap and Secret mentioned here.

**Next:** [[09 - Configuration Surfaces]]
