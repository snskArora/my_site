#argocd #image-updater #promotion #manifests

# Update strategies and write-back methods

> [!abstract] What you will learn
> - How Image Updater turns a registry's tag list into one candidate: the tag position of `imageName`, `allowTags`, `ignoreTags` and platforms.
> - The five update strategies (`semver`, `newest-build`, `alphabetical`, `digest`, `calver`), what each one reads from the registry, and what each one writes.
> - Why only the `digest` strategy writes digests, and what that means for promoting immutable artifacts.
> - What the `argocd` write-back method changes on the Application, per source type, and why the docs call it "pseudo-persistent".
> - What the `git` method commits: the `.argocd-source-<appName>.yaml` override file, a `kustomization.yaml`, or a Helm values file, and how Argo CD reads each one back.
> - Branch handling, pull request mode, commit authorship, commit templates and signing.
> - The failure modes that come from these choices, read from the source at v1.5.1.

## The problem

[[01 - Image Updater Architecture]] showed the loop: find a newer image, change the desired state, let Argo CD deploy. Two decisions inside that loop decide whether it is safe. The first is *which* tag counts as newer. A registry holds `1.4.3`, `1.5.0-rc1`, `latest`, `main-7f3a9c1` and `2026.11.30` side by side, and "newest" means something different for each naming scheme. The second is *where* the new version is written. A change made only to the live Application object is invisible in Git and lost on the next sync from Git, while a change committed to Git is permanent, reviewable and revertible.

This chapter covers both decisions: the update strategies that pick the version, and the write-back methods that record it.

## From tag list to candidate

Each configured image goes through the same filter chain in `UpdateApplication` and `RegistryEndpoint.GetTags` (`pkg/argocd/update.go` and `registry-scanner/pkg/registry/registry.go` in argocd-image-updater v1.5.1).

```mermaid
flowchart LR
    T["All tags in the repository"] --> A["allowTags match function"]
    A --> I["ignoreTags globs"]
    I --> D{"Strategy needs metadata?"}
    D -->|"newest-build, digest"| M["Fetch manifests, filter by platform"]
    D -->|"semver, alphabetical, calver"| S["Use names only"]
    M --> O["Sort by strategy"]
    S --> O
    O --> C["Constraint check: semver range, digest tag, calver layout"]
    C --> N["Last element = candidate"]
```

**The tag position of `imageName`.** The part after the colon in `imageName` is not "the current tag". Its meaning depends on the strategy: a semantic version constraint for `semver` (for example `registry.example.com/guestbook:~1.4`), the one tag to follow for `digest` (`...:latest`), and the tag layout for `calver` (`...:vYYYY-0M-0D`). For `newest-build` and `alphabetical` it has no effect: "If you use an update strategy other than `semver`, `digest` or `calver`, the `version_constraint` will not have any effect and all tags returned from the registry will be considered for update" (`docs/configuration/images.md`).

**`allowTags`.** A match function, not a bare regular expression. `ParseMatch` in `registry-scanner/pkg/image/options.go` accepts `regexp:<expression>` and `any`; an empty value allows all tags. Anything else, including an unknown function name or a regular expression that does not compile, returns `MatchFuncNone`, which matches nothing. The docs state the intent: "no tag will be matched at all to prevent considering (and possibly update to) the wrong tags by accident." Note that the CRD field comment says "AllowTags is a regex pattern"; the `regexp:` prefix is still required.

**`ignoreTags`.** A list of glob patterns matched with Go's `filepath.Match` (`VersionConstraint.IsTagIgnored`). `ignoreTags: ["*"]` ignores every tag, which the docs suggest as the way to pause updates for one image "without removing all the configuration". Regular expressions are not supported here.

**Platforms.** Strategies that fetch image metadata only accept images built for the allowed platforms. Without `platforms`, the allowed platform is the one the controller itself runs on (`GetPlatformOptions`). In a mixed `amd64` and `arm64` cluster, list every platform your workloads run on, or a multi-arch-unaware choice may pick a tag without a manifest for your nodes. For strategies that only read names, `platforms` has no effect (`docs/configuration/images.md`, "Image platforms").

## The five strategies

All strategies except `digest` "assume tags to be immutable and that new images will be pushed with a new, unique tag" (`docs/basics/update-strategies.md`). `ParseUpdateStrategy` (`registry-scanner/pkg/image/options.go`) accepts the names below, treats the old names `latest` and `name` as aliases with a deprecation warning, and falls back to `semver` with the warning "Unknown sort option ... -- using semver" for anything else.

| Strategy | Picks | Reads from the registry | What is written | Typical tags |
|---|---|---|---|---|
| `semver` (default) | Highest version satisfying the constraint | Tag names only | The tag, for example `1.4.3` | `1.4.3`, `v2.0.1` |
| `newest-build` (alias `latest`) | Most recent image creation date | Manifest and config of every remaining tag | The tag | Commit SHAs, build IDs |
| `alphabetical` (alias `name`) | Last tag in a byte-wise sort | Tag names only | The tag | Zero-padded dates |
| `digest` | Current digest of one named tag | Manifest of that one tag | `tag@sha256:...` | `latest`, `staging` |
| `calver` | Newest calendar version matching the layout | Tag names only | The tag | `2026.11.30`, `v2026-11-30-2` |

### semver

The constraint uses the Masterminds semver library's syntax (`~1.4` for patch releases of 1.4, `1.x` or `^1.0` for any 1.y.z, and so on). `GetNewestVersionFromTags` (`registry-scanner/pkg/image/version.go`) sorts the parseable tags by semantic version, silently drops tags that do not parse, checks each against the constraint, and returns the last one that passes. An empty constraint becomes `*`, so the highest release wins and pre-releases stay excluded. Pre-releases need a constraint with a `-0` suffix, such as `2.x-0`. A leading `v` is tolerated on both sides: "a constraint of `v1.x` would match a tag `1.0` and a constraint of `1.x` also matches a tag `v1.0`". The running tag does not need to be semver; an Application running `latest` can be moved onto `1.x`.

### newest-build

Picks the tag whose image was *built* most recently, read from image metadata, so it fetches a manifest for every remaining tag. `SortByDate` (`registry-scanner/pkg/tag/tag.go`) breaks ties by tag name, which is why an image tagged `f33bacd`, `dev` and `latest` resolves to `latest`: the docs warn about exactly this and recommend an `allowTags` such as `regexp:^[0-9a-f]{7}$`. Three more warnings from `docs/basics/update-strategies.md`: it counts against Docker Hub pull limits ("it is not recommended to use the `latest` or `newest-build` update strategy with images hosted on Docker Hub"), it cannot work with reproducible builds that fix the creation date, and the build date is not the push date.

### alphabetical

Sorts tag names byte by byte and takes the last. It only works when every numeric field is zero-padded to a fixed width: "With tags such as `2026-9-01` and `2026-10-03`, the unpadded `9` sorts above `10` and the image stays pinned to the older tag without any error being logged." Always pair it with an `allowTags` that admits only one naming scheme.

### digest

Follows one mutable tag. The tag in `imageName` is required: `GetTags` returns "cannot use update strategy 'digest' for image ... without a version constraint" otherwise. It keeps only that tag, fetches its manifest to read the digest, and updates "when either the currently running image has a non-digest specification (e.g. uses a tag), or the currently used digest differs from what is found in the registry" (`needsUpdate` in `pkg/argocd/update.go`). The digest strategy is the only one whose results are never cached (`UpdateStrategy.IsCacheable` returns false), because the point is to notice a re-pushed tag. What gets written is `tag@sha256:<digest>` (`ContainerImage.GetFullNameWithTag`), so the Pods restart onto the exact content even though the tag name did not change.

### calver

Added in v1.4.0. Decodes each tag into the segments of a calendar versioning scheme and compares them as numbers, so `2026-9-01` correctly sorts below `2026-10-03`. The tag position holds the layout, defaulting to `YYYY.0M.0D`, and tokens include `YYYY`, `YY`, `0Y`, `MM`, `0M`, `WW`, `0W`, `DD`, `0D`, `MAJOR`, `MINOR`, `MICRO` and `MODIFIER`. Tags that do not match the layout are ignored. A `MODIFIER` marks a pre-release that never outranks the plain release, which is why the docs warn that a layout ending in `-MODIFIER` "will move an application running `v2026-01-30-alpine` onto the non-alpine `v2026-02-01`": write a variant suffix into the layout as a literal instead. Layouts are validated when the configuration is read (`ContainerImage.ValidateUpdateStrategy`), and an invalid one skips the image with a warning rather than querying the registry every cycle. Writing a concrete tag like `some/image:v2026-01-30` in the tag position is "a configuration error".

> [!warning] Only `digest` writes digests
> [[06 - Environments and Promotion Models]] recommends promoting immutable digests. With `semver`, `newest-build`, `alphabetical` and `calver`, Image Updater writes a tag name, not a digest (`setAppImage` receives `applicationImage.WithTag(latest)`, and the strategies other than `digest` never fill `TagDigest`). If your registry allows tags to be overwritten, the written tag can later point at different content. Make tags immutable in the registry, or follow a tag with the `digest` strategy, or let CI write digests ([[04 - Promotion Pipelines]]).

## Write-back methods

The method is chosen in `writeBackConfig.method`, at the top of the CR's `spec` or per `applicationRef`, never per image. The CRD accepts `argocd`, `git`, or `git:<credentials reference>` (pattern `^(argocd|git|git:[a-zA-Z0-9][a-zA-Z0-9-._/:]*)$`), and `argocd` is the default (`newWBCFromSettings` in `pkg/argocd/argocd.go`).

### The `argocd` method

The controller sets the new image on the in-memory Application and writes the spec back through the Kubernetes API (`ArgoCDK8sClient.UpdateSpec`). What changes depends on the source type, as decided by `getApplicationType`:

- **Helm.** `SetHelmImage` merges parameters into `spec.source.helm.parameters`, each with `forceString: true`. By default it sets `image.name` (the image without tag) and `image.tag` (the tag, or `tag@digest`). With `manifestTargets.helm.spec`, it sets one parameter to the full reference instead. If only one of `name` and `tag` is configured, only that one is written, so images sharing a values file do not overwrite each other under the default names.
- **Kustomize.** `SetKustomizeImage` sets an entry in `spec.source.kustomize.images`, either `registry.example.com/guestbook:1.4.3` or, with `manifestTargets.kustomize.name`, `<original name>=<new image>`, the same form as `kustomize edit set image`.
- **Plugin.** With `manifestTargets.plugin`, `SetPluginImage` sets entries in `spec.source.plugin.env` (separate name and tag variables, or one `spec` variable).
- **Multiple sources and the source hydrator.** For multi-source Applications, `getApplicationSource` picks the source whose type matches (explicit `helm`, `kustomize` or `plugin` block first, then `status.sourceTypes` by index). For Applications that use the source hydrator (supported since v1.3.0), it edits `spec.sourceHydrator.drySource`, and `persistSourceHydratorMutation` copies the change back ([[09 - The Source Hydrator]]).

The docs call this method "pseudo-persistent. If you delete the Application resource from the cluster and re-create it, changes made by Image Updater will be gone. The same is true if you manage your Application resources using Git, and the version stored in Git is synced over the resource in the cluster. This method is most suitable for Applications also created imperatively, i.e. using the Web UI or CLI" (`docs/basics/update-methods.md`). Git never shows what runs, and rollback by Git revert is impossible because Git never knew.

### The `git` method

The `git` method "uses Git to permanently store its parameter overrides along with the Application's resource manifests". The workflow, from `docs/basics/update-methods.md` and `commitChangesGit` in `pkg/argocd/git.go`:

1. Resolve credentials (`wbc.GetCreds`), create a temporary directory, and initialise a Git client for the repository: `gitConfig.repository` if set, otherwise the Application source's `repoURL`. When the source is a Helm chart repository, `gitConfig.repository` is required, because "GIT will simply fail" against a chart repository.
2. Pick the branch: `gitConfig.branch` if set, otherwise the source's `targetRevision`. `HEAD` or an empty value is resolved to the remote default branch with `git remote show origin`. The docs are clear that the Application "really should track a branch instead of a revision"; if it tracks a tag or a commit SHA you must set `gitConfig.branch`, and Argo CD will still not deploy the commit until the Application tracks that branch.
3. Shallow-fetch the branch (depth 1), check out the push branch, and call the writer for the target (below). If the target already holds the desired content, nothing is committed.
4. Commit with the configured author, message, signing key and sign-off, and push. There is no rebase and no retry inside the cycle: if someone else pushed in between, the push fails, the error is counted, and the next cycle starts again from a fresh clone.

**Write-back targets.** `gitConfig.writeBackTarget` chooses the file:

| Target | File written | Format | How Argo CD uses it |
|---|---|---|---|
| Not set (default) | `<source path>/.argocd-source-<appName>.yaml`, or `.argocd-source-<namespace>_<appName>.yaml` when the Application is not in the controller's Argo CD namespace (`parseDefaultTarget`) | `helm.parameters`, `kustomize.images` or `plugin.env` | The repo server merges it into the source before rendering ([[01 - Application Sources and Tool Detection]]) |
| `kustomization` or `kustomization:<dir>` | The `kustomization.yaml` in the source path, a relative directory (`kustomization:../../base`) or an absolute one (`kustomization:/config/overlays/bar`) | The `images` list, "as though you ran `kustomize edit set image`" | Ordinary Kustomize input |
| `helmvalues` or `helmvalues:<file>` | `values.yaml` in the source path, or the named file, relative or absolute from the repository root | The configured Helm keys, edited in place | Ordinary Helm values, if the Application uses that file |

A bare target such as `config/kustomization.yaml` without the `kustomization:` prefix is rejected by `newWBCFromSettings`, because writing a parameter override file over a real kustomization "would discard its existing content". `writeKustomization` keeps the original field order, indentation, blank lines and document-start marker to keep diffs small. For `helmvalues`, `marshalParamsOverride` edits only the configured keys, supports list indexes such as `images[0].tag`, keeps a short image name short if the file used one, and starts an empty file with the comment `auto generated by argocd image updater`.

**How Argo CD reads the override file.** In argo-cd v3.6.3, `mergeSourceParameters` (`reposerver/repository/repository.go`) reads `.argocd-source.yaml` and then `.argocd-source-<appName>.yaml` from the source path and applies each to the Application source as a JSON merge patch (RFC 7386, a format in which a JSON document describes changes to another), then restores `chart`, `path`, `repoURL` and `targetRevision`, so only tool settings can be overridden. A merge patch replaces arrays whole. Since the fix for GitHub issue #1174 (a test of that name is in `pkg/argocd/update_test.go`), Image Updater writes only the Helm parameters it manages into the file. So, following from those two facts, a Helm Application that also sets other `spec.source.helm.parameters` in its spec loses them at render time once the override file exists: the file's `helm.parameters` list replaces the spec's list. Keep other parameters in values files, or use the `helmvalues` target.

> [!example] What the default target writes for a Helm Application
> `.argocd-source-guestbook-dev.yaml` after an update to `1.4.3`, in the format the unit tests expect:
>
> ```yaml
> helm:
>   parameters:
>   - name: image.name
>     value: registry.example.com/guestbook
>     forcestring: true
>   - name: image.tag
>     value: 1.4.3
>     forcestring: true
> ```

**Credentials.** By default the `git` method "re-uses the credentials you have configured in Argo CD for accessing the repository" (`repocreds`, looked up with `ArgocdDB.GetRepository` for the Application's project). `git:secret:<name>` or `git:secret:<namespace>/<name>` uses a Secret instead, and the namespace must equal the CR's namespace (enforced in `getCredsFromSecret` since v1.3.0). The Secret holds `username` and `password` (a token) for HTTPS, `sshPrivateKey` for SSH, or `githubAppID`, `githubAppInstallationID` and `githubAppPrivateKey` for a GitHub App, plus optional fields.

> [!danger] Secret-based Git credentials skip verification by default
> For SSH and username/password Secrets, "TLS certificate verification is skipped for user credentials" and "SSH host key verification is skipped for secret-based SSH credentials" unless the Secret sets `insecure: "false"` (`docs/basics/update-methods.md`; `parseLegacyInsecure` in `pkg/argocd/gitcreds.go` returns `true` when the field is absent). A network attacker in the path can then impersonate the Git server and capture the token or redirect the push. Set `insecure: "false"` on every write-back Secret. GitHub App Secrets default to `false`. With verification on, SSH host keys come from the `argocd-ssh-known-hosts-cm` ConfigMap mounted at `/app/config/ssh`.

### Branches: same branch, write branch, pull request

- **Same branch (default).** Commit and push to the branch the Application tracks. Argo CD deploys on its next poll or webhook.
- **Separate write branch.** `branch: "base:target"` checks out `base` and pushes to `target`; `":target"` keeps the Application's `targetRevision` as the base. The target is a Go template with `.Images` (each with `.Name`, `.Alias`, `.OldTag`, `.NewTag`), `.SHA256` (a hash of the change set), `.TargetKey`, `.AppNamespace` and `.AppName`, truncated at 255 characters. If the target branch already exists on the remote, the controller checks it out and commits on top; if not, it creates it from the base. When the push branch differs from the checkout branch, `Push` runs `git push -f` (`ext/git/writer.go`). This mode only creates branches; something else must open and merge a pull request, and until then Argo CD deploys nothing.
- **Pull request mode** (since v1.2.0). Add `gitConfig.pullRequest` with exactly one of `github`, `gitlab`, `azuredevops` or `gitea` (enforced by the CRD and by `countPullRequestProviders`). The controller pushes to a head branch named `image-updater-<targetKey>-<sha256>` (`PRBranchTemplate` in `pkg/argocd/pr_service.go`) and opens a pull or merge request into `gitConfig.branch`. The colon form of `branch` is a validation error in this mode.

How pull request mode behaves, from `commitChangesPR`, `skipIfPRExists` and `commitChangesLocked`:

- **Before cloning**, it asks the SCM API whether an open request from the computed head branch to the base exists; if so, the whole clone, commit, push and create sequence is skipped. An existing request found at creation time is treated as success.
- **Deduplication per cycle.** Applications that share a write-back target (same repository, base branch and target path, hashed into the 8-character `TargetKey`) produce one request per cycle; `SyncIterationState.MarkPRCreated` makes the second Application skip.
- **No changes, no request.** If the writer finds nothing to change on a newly created head branch, no request is opened (fixed in v1.4.0).
- **Title and body** come from the commit message: first line as title, the rest as body, truncated at 255 and 65,536 characters (Azure DevOps bodies at 4,000). Defaults are `chore: update images for <namespace>/<appName>` and a one-line body.
- **Labels** from `pullRequest.labels` are applied at creation by GitLab and in follow-up calls by the others, where a failure only logs a warning.
- **Credentials** must carry an HTTP token, so a personal access token or a GitHub App: "SSH keys cannot be used because they do not provide the HTTP token needed to call the SCM API". `commitChangesPR` returns "credentials type ... do not support PR creation" otherwise.
- **TLS** is always verified for SCM API calls, "regardless of the repository's `insecure` setting, because those calls carry the access token", using the certificates in `ARGOCD_TLS_DATA_PATH` (for example a mount of `argocd-tls-certs-cm`).

> [!warning] Superseded pull requests stay open
> The head branch name hashes the image name, old tag and new tag of every change (`TemplateBranchName` in `pkg/argocd/git.go`). Until a request is merged, the running version stays old, so when `1.4.4` appears while the `1.4.2` to `1.4.3` request is still open, the change set differs, a new head branch and a new request are created, and nothing in `pkg/argocd/pr_*.go` closes the older one. Review promptly or close superseded requests with automation.

### Commits: author, message, signing

- **Author.** `--git-commit-user` and `--git-commit-email` (ConfigMap `git.user` and `git.email`), default `argocd-image-updater <noreply@argoproj.io>`.
- **Message.** A Go `text/template` from the ConfigMap key `git.commit-message-template`, mounted at `/app/config/commit.template`. The default (`common.DefaultGitCommitMessage`) is `build: automatic update of {{ .AppName }}` followed by one `updates image {{ .Image }} tag '{{ .OldTag }}' to '{{ .NewTag }}'` line per change. `.AppChanges[].Labels` holds the image's OCI labels, such as `org.opencontainers.image.revision`, but `GetTags` only reads image metadata for `newest-build` and `digest`, so with name-only strategies the map is empty. `argocd-image-updater template <file>` renders a template with sample data.
- **Signing.** `git.commit-signing-key` with `git.commit-signing-method` `openpgp` (default) or `ssh`, and `git.commit-sign-off: "true"` for a `Signed-off-by` trailer. Signed commits let Argo CD's GnuPG source verification or branch protection rules check them ([[02 - Supply Chain and Source Integrity]]).
- **GitHub API commits.** `--git-commit-method api` (or `GIT_COMMIT_METHOD=api`) creates commits through GitHub's GraphQL API when the credentials are a GitHub App, so GitHub signs them and shows them as Verified. Author and signing settings are ignored in that mode, other credential types fall back to the command line with a warning, and the docs warn about the GraphQL rate limit with many applications.

## Example

The guestbook runs in `dev` with Helm, following the moving `main` tag by digest and written back directly. In `prod` it follows `1.x` releases, written to the prod values file through pull requests on the Gitea-compatible server `git.example.com`.

```yaml
apiVersion: argocd-image-updater.argoproj.io/v1alpha1
kind: ImageUpdater
metadata:
  name: guestbook
  namespace: argocd
spec:
  writeBackConfig:
    method: "git:secret:guestbook-scm-token"
    gitConfig:
      repository: "https://git.example.com/platform/guestbook-config.git"
      branch: main
  applicationRefs:
    - namePattern: "guestbook-dev"
      writeBackConfig:
        gitConfig:
          writeBackTarget: "helmvalues:/envs/dev/values.yaml"
      images:
        - alias: guestbook
          imageName: "registry.example.com/guestbook:main"
          commonUpdateSettings:
            updateStrategy: digest
            platforms: ["linux/amd64", "linux/arm64"]
          manifestTargets:
            helm:
              name: image.repository
              tag: image.tag
    - namePattern: "guestbook-prod"
      writeBackConfig:
        gitConfig:
          writeBackTarget: "helmvalues:/envs/prod/values.yaml"
          pullRequest:
            gitea: {}
            labels:
              - image-update
              - needs-prod-review
      images:
        - alias: guestbook
          imageName: "registry.example.com/guestbook:1.x"
          commonUpdateSettings:
            updateStrategy: semver
            allowTags: "regexp:^1\\.[0-9]+\\.[0-9]+$"
          manifestTargets:
            helm:
              name: image.repository
              tag: image.tag
```

The token Secret, with verification turned on:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: guestbook-scm-token
  namespace: argocd
type: Opaque
stringData:
  username: image-updater
  password: "<access token with write:repository and write:issue>"
  insecure: "false"
```

And the commit message template, so reviewers see where each image came from:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-image-updater-config
  namespace: argocd
data:
  git.commit-message-template: |
    chore(images): update {{ .AppName }}

    {{ range .AppChanges -}}
    {{ .Image }}: {{ .OldTag }} -> {{ .NewTag }}
    {{ end -}}
```

What happens: for `guestbook-dev`, each cycle reads the `main` tag's manifest, and when the digest changes, commits `image.tag: main@sha256:...` to `envs/dev/values.yaml` on `main`. For `guestbook-prod`, when `1.5.0` is published, the controller checks for an open request from `image-updater-<key>-<sha>`, finds none, pushes the head branch with `image.tag: 1.5.0` in `envs/prod/values.yaml`, and opens a pull request titled `chore(images): update guestbook-prod` with both labels. Prod changes only after a reviewer merges.

> [!info] Built from
> `docs/basics/update-strategies.md`, `docs/basics/update-methods.md` ("Git Write-Back Target", "Specifying Git credentials", "Git Pull Request", "Gitea", "Changing the Git commit message") and `docs/configuration/images.md` in argocd-image-updater v1.5.1. Not executed for this book.

## Under the hood

In the order the code runs, argocd-image-updater at v1.5.1:

1. **`pkg/argocd/argocd.go`, `newWBCFromSettings`.** Defaults to `WriteBackApplication`. For `git` or `git:<creds>`, splits the credentials reference (default `repocreds`), parses `writeBackTarget` (`parseKustomizeBase` for `kustomization`, `parseTarget` for `helmvalues`, rejection of bare kustomization file names), calls `parseGitConfig` (branch split on `:`, repository default from the source, `getGitCredsSource`) and, for pull request mode, rejects colon branches, counts providers and sanitises labels.
2. **`parseImageList`.** Merges `commonUpdateSettings`, builds the image (`newImageFromCommonUpdateSettings`, default strategy `StrategySemVer`), applies `manifestTargets`, verification settings, and `ValidateUpdateStrategy` (the calver layout check).
3. **`pkg/argocd/update.go`, `UpdateApplication`.** Builds the `VersionConstraint` from the tag position, strategy, `ParseMatch(allowTags)`, `ignoreTags` and platform options with `WithMetadata(vc.Strategy.NeedsMetadata())`.
4. **`registry-scanner/pkg/registry/registry.go`, `RegistryEndpoint.GetTags`.** Lists tags, applies the match function, ignore list and (for `digest`) the single-tag filter. For strategies other than `newest-build` and `digest`, or registries configured as time-sorted, it builds tags from names only. Otherwise it fetches manifests with bounded concurrency (`MaxMetadataConcurrency`), reads creation date, labels and digest through `TagMetadata`, and caches results unless the strategy is `digest`.
5. **`registry-scanner/pkg/image/version.go`, `GetNewestVersionFromTags`.** Sorts (`SortBySemVer`, `SortByDate`, `SortAlphabetically`, `SortByCalVer`), applies the semver constraint or digest tag match, and returns the last candidate.
6. **Back in `UpdateApplication`.** `needsUpdate`, `getAppImage` (skip if already set), verification, then `setAppImage`, which dispatches to `SetHelmImage`, `SetKustomizeImage` or `SetPluginImage` on the in-memory Application. Up-to-date images are also re-set so the override file lists every image.
7. **`commitChanges`.** For the `argocd` method, `UpdateSpec`. For `git`, `commitChangesGit` or `commitChangesPR` with `writeOverrides` (which calls `marshalParamsOverride` and skips the commit when the file would not change) or `writeKustomization` (which calls `updateKustomizeFile` with a kyaml image filter).
8. **`pkg/argocd/git.go`, `commitChangesGit`.** Init, branch resolution, `TemplateBranchName` for write branches and `PRBranchTemplate`, `ShallowFetch`, `Branch`, `Checkout`, the writer, then either `commitChangesGithubAPI` (API mode with GitHub App credentials) or `Config`, `Commit` and `Push`.
9. **`pkg/argocd/pr_service.go`.** `skipIfPRExists` before the clone, `buildPullRequest` for title and body, then the provider service (`pr_github.go`, `mr_gitlab.go`, `pr_azuredevops.go`, `pr_gitea.go`) `create`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Never updates; debug log says "found 0 from N tags eligible" or "no tags ... matched constraint" | Constraint excludes everything, or tags are not semver | Check the constraint; use `calver`, `alphabetical` or `newest-build` with `allowTags` for non-semver tags |
| Never updates, no error | `allowTags` without the `regexp:` prefix, or a regular expression that does not compile: `MatchFuncNone` matches nothing | Write `regexp:<expression>`; look for "Invalid match option syntax" or "Could not compile regexp" warnings |
| `newest-build` picks `latest` or `dev` instead of the SHA tag | Several tags on one image share a build date; ties sort by name | Restrict with `allowTags` |
| Image stuck on an older date tag | `alphabetical` with unpadded fields | Pad tags or switch to `calver` |
| Updated to a tag whose content later changed | Mutable tags with a name-based strategy | Immutable tags in the registry, or the `digest` strategy, or CI-written digests |
| Image moved from the `-alpine` variant to the plain one | `calver` layout ending in `MODIFIER` | Put the variant suffix in the layout as a literal |
| Updates disappear after the next sync | `argocd` method on an Application managed from Git | Switch to `git` write-back |
| Other `helm.parameters` from the Application spec stop taking effect after the first Git write-back | Override file lists only managed parameters, and Argo CD applies it as a JSON merge patch, which replaces the list | Move those parameters to values files, or use the `helmvalues` target |
| `git write-back target ... looks like a standard kustomization file` | Bare file target pointing at a kustomization | Use `kustomization:<dir>` |
| Commits land but Argo CD never deploys them | Application tracks a tag or SHA while write-back goes to a branch, or a `base:target` write branch nobody merges | Track the branch; merge write branches |
| Push rejected intermittently | Another writer pushed between fetch and push; no rebase in the cycle | Usually self-heals next cycle; avoid other writers to the same file |
| `credentials type ... do not support PR creation` | SSH credentials in pull request mode | Use a token or a GitHub App |
| Many open image-update pull requests for one service | Each new version opens a new request; older ones are not closed | Merge or close promptly; automate closing superseded requests |
| `pullRequest mode does not support colon branch format` | `branch: "main:foo"` with `pullRequest` | Set only the base branch |
| Commit template renders with empty labels | Strategy does not fetch metadata | Use `newest-build` or `digest`, or drop labels from the template |

## Debugging

- **See what a policy picks, offline.** `argocd-image-updater test registry.example.com/guestbook --semver-constraint '1.x' --allow-tags 'regexp:^1\.[0-9]+\.[0-9]+$'` or `--update-strategy digest`, `--update-strategy calver --calver-layout vYYYY-0M-0D`, plus `--platforms` and `--credentials` (`cmd/test.go`). Its default log level is `debug`, so it prints the filtering steps.
- **Controller logs at `debug` or `trace`.** `Using version constraint '...' when looking for a new tag`, `found N from M tags eligible for consideration`, `no tags for image ... matched constraint`, `Removing tag ... because it either didn't match defined pattern or is ignored` (trace), `"latest" strategy has been renamed to "newest-build"`, `Unknown sort option ... -- using semver`, `New image ... already set in spec`, `target parameter file and marshaled data are the same, skipping commit.`, `no changes to write back for application, skipping commit and push`.
- **Git and pull requests.** `could not get creds for repo`, `resolved remote default branch to '...'`, `Creating branch '...' and using that for push operations`, `open PR from "..." to "..." already exists, skipping update`, `Skipping PR creation: another application already created a PR for the same write-back target in this cycle`, `git-commit-method 'api' requires GitHub App credentials ... falling back`.
- **Check what Argo CD renders.** After a Git write-back, `argocd app manifests guestbook-dev --source live` versus `--source git`, and `argocd app diff guestbook-dev`, show whether the override took effect ([[02 - How Diffing Works]]).
- **Dry run.** `--dry-run` logs "Dry run - not committing N changes to application" and writes nothing.

## When to use each strategy and method

| Situation | Strategy | Method |
|---|---|---|
| Released software with semantic versions | `semver` with a constraint (`~1.4`, `1.x`) | `git`, pull request mode for production |
| Every CI build tagged with a commit SHA, deploy the newest to `dev` | `newest-build` with `allowTags` | `git` direct push |
| An environment-named mutable tag (`staging`) that CI re-pushes | `digest` | `git` |
| Date-stamped releases | `calver` | `git` |
| Fixed-width sortable tags with no other structure | `alphabetical` with `allowTags` | `git` |
| Applications created in the UI, nothing in Git, throwaway environments | Any | `argocd` |
| Branch protection forbids pushes to the tracked branch | Any | `git` with `pullRequest` |
| Kustomize users who want plain `kustomize build` to match what Argo CD renders | Any | `git` with `writeBackTarget: kustomization` |
| Helm users who keep everything in values files | Any | `git` with `writeBackTarget: helmvalues:<file>` |

## Sources

- argocd-image-updater v1.5.1 docs: `docs/basics/update-strategies.md`, `docs/basics/update-methods.md`, `docs/configuration/images.md`, `docs/configuration/applications.md`: https://github.com/argoproj-labs/argocd-image-updater/tree/v1.5.1/docs
- argocd-image-updater `registry-scanner/pkg/image/version.go` at v1.5.1: `GetNewestVersionFromTags`, `ValidateUpdateStrategy`, `IsTagIgnored`, `IsCacheable`, `NeedsMetadata`, `NeedsVersionConstraint`; `registry-scanner/pkg/image/options.go`: `ParseUpdateStrategy`, `ParseMatch`, `GetPlatformOptions`; `registry-scanner/pkg/image/image.go`: `GetFullNameWithTag`, `GetTagWithDigest`
- argocd-image-updater `registry-scanner/pkg/tag/tag.go` (`SortAlphabetically`, `SortByDate`, `SortBySemVer`, `ImageTag.Equals`) and `registry-scanner/pkg/registry/registry.go` (`RegistryEndpoint.GetTags`) at v1.5.1
- argocd-image-updater `pkg/argocd/argocd.go` at v1.5.1: `newWBCFromSettings`, `SetHelmImage`, `SetKustomizeImage`, `SetPluginImage`, `getApplicationType`, `getApplicationSource`, `persistSourceHydratorMutation`
- argocd-image-updater `pkg/argocd/update.go` (`UpdateApplication`, `needsUpdate`, `marshalParamsOverride`, `parseDefaultTarget`, `parseKustomizeBase`, `parseTarget`, `parseGitConfig`, `commitChanges`), `pkg/argocd/git.go` (`TemplateCommitMessage`, `TemplateBranchName`, `commitChangesGit`, `writeOverrides`, `writeKustomization`), `pkg/argocd/pr_service.go` (`PRBranchTemplate`, `buildPullRequest`, `commitChangesPR`, `skipIfPRExists`), `pkg/argocd/gitcreds.go` (`getCredsFromSecret`, `parseLegacyInsecure`), `pkg/argocd/types.go`, `pkg/argocd/update_test.go` ("GitHub issue #1174 - only image-managed Helm parameters are committed"), `pkg/common/constants.go`, `ext/git/writer.go` (`Push`), `cmd/test.go` at v1.5.1
- argocd-image-updater v1.4.0 release notes (calver, Gitea and Azure DevOps pull requests, skipping empty pull requests): https://github.com/argoproj-labs/argocd-image-updater/releases/tag/v1.4.0 (read 2026-11-30)
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `mergeSourceParameters`; `docs/user-guide/parameters.md` ("Store Overrides In Git")
- RFC 7386, JSON Merge Patch: https://www.rfc-editor.org/rfc/rfc7386
- Masterminds semver constraint syntax: https://github.com/Masterminds/semver#checking-version-constraints

## Key takeaways

- The tag position of `imageName` is a constraint (`semver`), the tag to follow (`digest`) or a layout (`calver`), and is ignored by `newest-build` and `alphabetical`.
- `allowTags` needs `regexp:` or `any`; anything malformed matches nothing. `ignoreTags` takes globs.
- Only `newest-build` and `digest` fetch image metadata; they cost registry pulls and are the only ones affected by `platforms`.
- Only `digest` writes digests. Name-based strategies write tag names, so registry tag immutability matters.
- The `argocd` method edits the live Application and is lost on any sync from Git; the `git` method commits an override file, a `kustomization.yaml` or a values file.
- Argo CD applies `.argocd-source-<appName>.yaml` as a JSON merge patch, so its lists replace the spec's lists.
- Pull request mode gives a review gate, deduplicates per write-back target and cycle, but does not close superseded requests.
- Secret-based SSH and username/password write-back credentials skip TLS and host key checks unless `insecure: "false"` is set.

## Common misconceptions

- **"`imageName` holds the current version."** It holds a constraint, a tag to follow or a layout; the current version comes from the running Pods.
- **"`allowTags: ^1\.4\..*$` filters tags."** Without `regexp:` it matches nothing, and the image silently stops updating.
- **"`newest-build` picks the most recently pushed tag."** It picks the most recently built image, by creation date.
- **"Image Updater pins digests."** Only with the `digest` strategy.
- **"Pull request mode updates the open request when a newer version appears."** It opens another one.
- **"Git write-back to a tag-tracking Application deploys."** The commit lands on a branch the Application does not track.

## Self-check questions

1. What does the tag in `registry.example.com/guestbook:main` mean under `semver`, `digest` and `newest-build`?
2. An image is configured with `allowTags: "^v[0-9]+$"`. What happens and why?
3. Which strategies fetch image manifests, and which two consequences follow from that?
4. What exactly does the `argocd` method change on a Kustomize Application, and what happens when its parent app-of-apps syncs?
5. A Helm Application sets `spec.source.helm.parameters: [{name: replicaCount, value: "3"}]` and uses Git write-back with the default target. What happens to `replicaCount` after the first update, and why?
6. With pull request mode, `1.4.3` is proposed, nobody merges, then `1.4.4` is published. How many open requests are there after the next cycle?
7. A team writes back with `branch: "main:staging"`. What does the controller do on the remote, and what must happen before Argo CD deploys anything?

> [!success]- Answers
> 1. Under `semver`, `main` is parsed as a semver constraint and fails, so nothing matches (the constraint error is logged). Under `digest`, it is the one tag to follow, and changes in its digest are written as `main@sha256:...`. Under `newest-build`, the tag position is ignored and all remaining tags are considered by build date.
> 2. `ParseMatch` splits on `:`; there is no colon, so it logs "Invalid match option syntax" and returns `MatchFuncNone`, which matches no tag. The image never updates. Write `regexp:^v[0-9]+$`.
> 3. `newest-build` and `digest`. They make extra registry requests (counting against pull limits), and they are the only strategies for which `platforms` filtering applies.
> 4. It merges an entry such as `registry.example.com/guestbook:1.4.3` into `spec.source.kustomize.images` on the live Application. When the parent syncs from Git (or self-heals), the child Application's spec is restored from Git and the change is lost.
> 5. The override file lists only `image.name` and `image.tag`. Argo CD applies it with a JSON merge patch, which replaces the whole `helm.parameters` list, so `replicaCount=3` is no longer passed to Helm and the chart default applies.
> 6. Two. The change set hash differs (`1.4.2` to `1.4.4` versus `1.4.2` to `1.4.3`), so a new head branch and request are created, and the old request is not closed.
> 7. It checks out `main`, creates or reuses the remote `staging` branch, commits, and force-pushes `staging` (`git push -f` because the push branch differs). Argo CD deploys only when an Application tracks `staging` or when someone merges `staging` into the branch the Application tracks.

## Exercises

1. Read `GetNewestVersionFromTags` in `registry-scanner/pkg/image/version.go`. Predict the result for tags `1.4.2`, `1.4.10`, `1.5.0-rc1`, `v1.4.9`, `latest` with constraint `~1.4`, then with `1.x-0`.
2. Read `mergeSourceParameters` in argo-cd v3.6.3 and `marshalParamsOverride` in Image Updater. Write down which Application spec fields an `.argocd-source-<appName>.yaml` can override and which it cannot, and design a test that proves the array-replacement behaviour on your own cluster.
3. Design a tag naming scheme for a service that ships nightly builds to `dev`, weekly release candidates to `staging` and releases to `prod`, and choose a strategy, constraint and `allowTags` per environment.
4. Write a GitHub branch protection or Gitea protected-branch configuration for `main` that allows Image Updater's pull requests but forbids its direct pushes, and explain how it interacts with the `image-updater-*` head branches.
5. Write a commit message template that puts the OCI `org.opencontainers.image.revision` label in the commit. For which strategies will it render a value?

## What changed in your mental model?

Before: Image Updater "bumps the tag". After: a version policy (tag position, match function, ignore globs, platform filter, strategy) produces one candidate, and a write-back method decides whether that candidate becomes durable desired state. Name-based strategies trust that tags are immutable; `digest` trusts nothing but the registry's current digest. The `argocd` method is a convenience for imperative setups; the `git` method makes promotion a commit, and pull request mode makes it a reviewed commit, with sharp edges around merge patches, force-pushed write branches and stale requests.

## Can you explain this to a teammate?

A teammate wants `newest-build` with the `argocd` method for production "because it is the simplest". In two minutes, explain what `newest-build` actually compares, why the `argocd` method is lost on the next Git sync, and what you would configure instead for production.

## Red-team this design

> Production follows `registry.example.com/guestbook` with `updateStrategy: newest-build` and no `allowTags`, so "whatever CI built last" ships. Write-back uses `git:secret:prod-git` with an SSH key and no `insecure` field, `branch: "main:prod-live"`, and the prod Application tracks `prod-live`. The Helm Application also sets `spec.source.helm.parameters` for `replicaCount` and `resources.limits.memory`. To reduce noise, the team sets `ignoreTags: ["*"]` on the prod image during freezes and removes it afterwards.

What can go wrong?

> [!success]- Discussion
> - **`newest-build` without `allowTags`:** any tag on the newest image wins, including `latest` or `dev` by the tie-break on names, and any image someone pushes to the repository, from any branch, ships to production. Use `semver` with a constraint and `allowTags`.
> - **SSH Secret without `insecure: "false"`:** host key verification is skipped, so a network attacker can impersonate the Git server and capture or redirect pushes.
> - **`main:prod-live` with Argo CD tracking `prod-live`:** every update force-pushes `prod-live` (`git push -f`), and the branch diverges from `main` with no review. Production effectively has its own unreviewed branch, the pattern [[06 - Environments and Promotion Models]] warns against.
> - **Spec-level Helm parameters:** once `.argocd-source-<appName>.yaml` exists with its own `helm.parameters`, the JSON merge patch replaces the spec's list and `replicaCount` and the memory limit fall back to chart defaults.
> - **Freeze by `ignoreTags`:** it works, but it is an edit to the CR that someone must remember to revert, and a newer CR edit can silently drop it. A sync window on prod plus pull request mode is a clearer freeze ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).

## Common interview and system-design question

*"Your team wants automatic image updates in every environment. How do you choose the version policy and how the change is recorded?"* A strong answer matches the strategy to the tag scheme (semver ranges for releases, `newest-build` with a tag filter for SHA-tagged dev builds, `digest` for mutable environment tags, `calver` for dated releases), insists on immutable tags or digests, and records every change in Git: direct commits for lower environments, pull requests into protected branches for production. Strong candidates explain the difference between the `argocd` and `git` methods, how Argo CD consumes `.argocd-source-<appName>.yaml` (merge patch), the trade-off of override file versus `kustomization.yaml` or values file targets, credential scoping and TLS verification for the write path, and how superseded pull requests are handled.

## What to build next

Read [[03 - Registries and Authentication]] for the other half of the loop: how the controller reaches registries, which credentials it uses, how registry webhooks trigger it, and how cosign signature verification gates an update.

**Next:** [[03 - Registries and Authentication]]
