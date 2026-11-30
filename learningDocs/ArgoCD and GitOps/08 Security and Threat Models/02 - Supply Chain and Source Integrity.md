#argocd #security #supply-chain #manifests

# Supply chain and source integrity

> [!abstract] What you will learn
> - The delivery supply chain behind every Argo CD sync, from a commit or a chart release to a running Pod, and which link verifies what.
> - What Argo CD itself verifies at v3.6.3: GnuPG signatures on Git commits and tags through AppProject `sourceIntegrity` policies, where those policies apply and where they do not.
> - What Argo CD does not verify (Helm provenance, OCI artifact signatures, container image signatures, remote bases and dependencies), and which tools fill each gap.
> - How pinning by commit SHA, chart version and OCI digest gives reproducibility, and why it is not the same as provenance.
> - Who can put content in front of the repo server, and how its isolation and published advisories shape what you should allow.
> - How to verify Argo CD's own release artefacts before you install them.

## The problem

Argo CD deploys what its sources say. If the sources are wrong, Argo CD deploys the wrong thing faithfully, with the controller's credentials, on every cluster the Application targets. The security docs put it directly: "an attacker with access to a trusted git repo would be able to affect the Kubernetes resources which are deployed", for example to "deploy malicious container images to the environment, or delete resources in git causing them to be pruned" (`docs/operator-manual/security.md`). GitOps moves the question "who may change production" to "who may change what Argo CD reads".

What Argo CD reads is rarely one repository. An Application's manifests can come from a Git commit, a Helm chart from a chart repository, an OCI artifact from a registry, Kustomize remote bases on other Git servers, Helm dependencies, value files fetched over HTTPS, and a plugin's own logic. The manifests then name container images that come from yet another registry. Each of those is a link in a supply chain, and each can be tampered with. A supply chain attack is any attack that changes what gets deployed by compromising one of those links instead of the cluster.

This chapter maps the chain, shows the one link Argo CD verifies cryptographically (signed Git commits), names the links it does not, and explains which other tools and practices cover them. The mechanics of Git as a source, including the internals of signature checking, are in [[04 - Git as the Source of Truth]]; this chapter builds on it and focuses on the security decisions.

## The delivery supply chain

```mermaid
flowchart LR
    DEV["Asha commits"] --> GIT[("Git repository")]
    CI["CI builds and pushes"] --> REG[("Image registry")]
    CI -->|"publishes"| CHART[("Helm or OCI chart registry")]
    CI -->|"updates tag in"| GIT
    GIT -->|"clone at SHA"| RS["argocd-repo-server"]
    CHART -->|"pull by version or digest"| RS
    RB[("Remote bases, Helm dependencies, value file URLs")] -->|"fetched during render"| RS
    RS -->|"manifests"| C["application controller"]
    C -->|"apply"| K["Kubernetes API"]
    K -->|"admission"| ADM["Admission policy"]
    ADM --> N["kubelet pulls images"]
    REG -->|"image by tag or digest"| N
```

| Link | Who can change it | What Argo CD checks at v3.6.3 | What else can check it |
|---|---|---|---|
| Git commit or tag | Anyone with push access to the tracked ref | GnuPG signature, if the project has a `sourceIntegrity` policy for the repository | Branch protection, required reviews, signed-commit rules on the Git server |
| Helm chart from a chart repository | The chart publisher, or whoever controls the repository | Nothing about authorship; version resolved from the index | Pin versions; mirror charts internally; verify provenance before mirroring |
| OCI artifact (chart or manifest bundle) | Whoever can push to the registry path | Nothing about authorship; resolved to a digest | Pin by digest; verify signatures before promotion; registry access control |
| Kustomize remote base, Helm dependency, value file URL | Owner of that remote location | Not covered by the project's repository allow-list for the initial clone (`docs/operator-manual/security.md`) | Vendor them into the repository, or pin to a SHA or version |
| Plugin logic (CMP) | Whoever builds the sidecar image and its configuration | Nothing | Treat the image as part of Argo CD's own supply chain |
| Container images named in manifests | Whoever can push to the image registry | Nothing; Argo CD never inspects images | Admission controllers that verify signatures; Image Updater's cosign verification before write-back |
| Argo CD itself | The Argo CD release process | Not applicable | cosign signatures and SLSA provenance on Argo CD releases |

The pattern is clear: Argo CD verifies the Git link and relies on pinning and on other tools for the rest.

## What Argo CD verifies: source integrity for Git

### The feature and its status

"Argo CD permits declaring criteria for application sources integrity that, when not met, will prevent an application from syncing with a `ResourceComparison` error" (`docs/user-guide/source-integrity.md`). The criteria live in the AppProject's `spec.sourceIntegrity`. At v3.6.3 there is exactly one method, Git GnuPG verification (GnuPG, the GNU Privacy Guard, an implementation of the OpenPGP signing standard), which "verifies that Git commits are GnuPG Signed". The API type confirms Git is the only kind: `SourceIntegrity` has just a `git` field, commented "A mandatory field until there are alternatives" (`pkg/apis/application/v1alpha1/source_integrity.go`).

Status at v3.6.3:

- The source integrity form arrived in 3.5 ("As of Argo CD 3.5, it is supported as one of the methods for source integrity verification", `docs/user-guide/source-integrity-git-gpg.md`). It is not listed in `docs/operator-manual/feature-maturity.md`, which lists only Alpha and Beta features, so it carries no Alpha or Beta label.
- It is configured only through AppProject manifests or the CLI (`argocd proj source-integrity git policies ...`): "UI is not supported yet".
- The older project field `signatureKeys` still works, converted behind the scenes into one `head` policy for every repository (`AppProject.EffectiveSourceIntegrity` in `pkg/apis/application/v1alpha1/types.go`), but it is deprecated: the old page says "GPG Signature verification is deprecated and will be removed in the next major Argo CD version" (`docs/user-guide/gpg-verification.md`). If both are set, `signatureKeys` is ignored with an error log.

### Policies, modes and keys

A policy names repositories by URL glob (a leading `!` excludes) and a GnuPG verification with a `mode` and a list of trusted key IDs. "Only one policy is applied per source repository, and sources not matched by any policy will not have its integrity verified." If two policies match one repository, `lookupGit` returns a check that always fails, so that "a mistake in argo cd configuration does not disable verification until fixed" (`util/sourceintegrity/source_integrity.go`).

| Mode | What is verified | Use it for |
|---|---|---|
| `none` | Nothing ("no following strategies are tried") | Explicitly exempting a repository matched by a broader glob |
| `head` | The commit the target revision resolves to, or, for an annotated tag, the tag's own signature | Repositories where only releases are signed, or where history is not yet signed |
| `strict` | The target revision and all its ancestors, back to the most recent seal commits | Repositories where every change must be signed |

A seal commit is a signed commit with an `Argocd-gpg-seal:` trailer in its message. It attests that the history before it was reviewed, so `strict` mode stops walking there. The docs' examples include introducing signing to an existing repository and retiring a person's key ("All his previous commits are trusted, but no new ones will be"). The command is `git commit --signoff --gpg-sign --trailer="Argocd-gpg-seal: <justification>"`.

Trusted public keys live in the `argocd-gpg-keys-cm` ConfigMap, one entry per key ID, which is mounted into the repo server and synchronised into its keyring. The trust model is deliberately flat: "Once the key is imported, ArgoCD will trust it." Managing keys needs RBAC on the `gpgkeys` resource (`get`, `create`, `delete`). A signature by a signing subkey is accepted when its primary key is listed in the policy (`gpgProblemMessage`).

### What a valid signature proves

A good signature proves that someone holding a trusted private key signed that commit or tag. It does not prove that anyone reviewed the change, that the content is safe, or that the signer was not coerced or compromised. Two consequences:

- **Signing keys are deploy credentials.** Anyone with a trusted key and push access to the tracked ref can deploy. Keep keys on hardware tokens, limit who holds them, and remove keys promptly (with a seal commit if history must stay valid).
- **Be careful which keys you trust.** The docs use GitHub's web-flow signing key (`4AEE18F83AFDEB23`, "GitHub (web-flow commit signing)") as an example of a key you might import. GitHub uses that key to sign commits made through its web interface, so trusting it trusts every such commit by anyone with write access, not one person.

### Where it applies, and where it does not

| Path | Verified? | Source |
|---|---|---|
| An Application's Git source (each source of a multi-source Application separately, by its own policy) | Yes | `controller/state.go`, `CompareAppState`; `docs/user-guide/source-integrity.md` |
| The dry source of the Source Hydrator (Beta) before hydration | Yes; hydration fails if verification is missing or fails | `controller/hydrator/hydrator.go` |
| Hydrated commits on the sync branch | Only if the commit server signs them (signing is Alpha since 3.6) and a policy trusts its key | [[08 - The Commit Server]], [[09 - The Source Hydrator]] |
| ApplicationSet Git generator listing files and directories | Yes, with a fixed `project` in the template; skipped when the project is templated | [[02 - List, Cluster and Git Generators]] |
| ApplicationSet OCI generator | No; `resolveSourceIntegrity` returns nil with the comment "OCI signature verification is not yet supported" | `applicationset/generators/oci.go` |
| Helm chart repository sources and OCI sources | No; `HasCriteria` skips sources where `IsOCI()` or `IsHelm()` is true | `util/sourceintegrity/source_integrity.go`, `HasCriteria` |
| Local manifests (`argocd app sync --local`) | Refused when a policy applies: "Cannot use local manifests when source integrity is enforced" | `server/application/application.go`, `Sync`; `controller/state.go` |
| Content fetched during rendering (remote bases, dependencies, value file URLs) | No; only the checked-out commit is verified | `reposerver/repository/repository.go`, `runRepoOperation` |

The last row matters most. A signed commit whose `kustomization.yaml` references `github.com/example/bases//web?ref=main` verifies, and then renders whatever is on that branch today.

> [!warning] Disabling GnuPG with policies still declared
> `ARGOCD_GPG_ENABLED=false` on the Argo CD components disables the GnuPG feature. With a policy still declared, `lookupGit` logs `SourceIntegrity criteria for git+gpg declared, but it is turned off by ARGOCD_GPG_ENABLED`. The exact behaviour across repeated calls is described in [[04 - Git as the Source of Truth]]. Do not rely on either outcome: remove the policies, or set `mode: none`, when you turn GnuPG off.

## What Argo CD does not verify

### Helm chart provenance

Helm can sign a chart into a provenance file (`.prov`) and check it with `helm pull --verify`. At v3.6.3 Argo CD's Helm client (`util/helm/cmd.go`) never passes `--verify`, and source integrity skips Helm sources. Argo CD resolves the chart version from the repository index and renders what it downloads. If chart authorship matters, verify provenance where charts enter your organisation (a mirroring job), and point Argo CD only at the mirror. The design proposal behind source integrity lists "Helm provenance" as a possible future provider (`docs/proposals/source-verification-policies.md`); it is not implemented at v3.6.3.

### OCI artifact signatures

An OCI source is resolved to a digest and cached by digest, which guarantees which bytes are deployed, not who produced them ([[05 - OCI Sources]]). The OCI client counts only content layers and skips others, with the comment "There are images which contains extra layers, such as provenance/attestation layers. Pending a better story to do this natively, we will skip such layers for now" (`util/oci/client.go`). Signatures stored as separate OCI referrers are not consulted. Verify signatures in the pipeline that promotes an artifact, and pin `targetRevision` to the digest you verified.

### Container image signatures

Argo CD never pulls or inspects the images that manifests name; the kubelet does, after the controller's apply has passed admission. Image signature verification therefore belongs to an admission controller in each managed cluster. The Argo CD docs encourage this for Argo CD's own images: "We encourage all users to verify signatures and provenances with your admission/policy controller of choice" (`docs/operator-manual/signed-release-assets.md`); the same policy can cover your workloads. Upstream of Git, Argo CD Image Updater can verify cosign signatures before it writes a new tag back ("an update is only applied if the image carries a valid signature from the configured public key", `docs/configuration/images.md` in `argocd-image-updater` at v1.5.1), so unsigned images never reach the repository ([[02 - Update Strategies and Write-Back Methods]], [[03 - Registries and Authentication]]). Reference images by digest in manifests where you can: a tag can be re-pointed, a digest cannot.

### Remote content during rendering

The repository allow-list in a project restricts which repository an Application may clone, but "both kustomize and helm contain features to reference and follow additional repositories (e.g. kustomize remote bases, helm chart dependencies), of which might not be in the repository allow-list" (`docs/operator-manual/security.md`). Inside the repo server:

- Kustomize remote bases are fetched by Kustomize with the Application repository's own credentials ([[03 - Kustomize in Argo CD]]).
- Helm dependencies are resolved against the project's permitted repositories and credential templates, with a `sourceRepos` check when a download fails ([[04 - Helm in Argo CD]]).
- Value files may be `https` or `http` URLs unless `helm.valuesFileSchemes` narrows the schemes ([[04 - Helm in Argo CD]]).
- `kustomize.buildOptions: --enable-helm` lets every kustomization inflate charts from any reachable repository, which `sourceRepos` does not govern ([[03 - Kustomize in Argo CD]]).

The robust answer is to vendor: commit remote bases and chart dependencies into the repository (or a mirror you control) so that the signed, reviewed commit contains everything that renders.

## Pinning: reproducibility, not provenance

| Source | Pin form | What it guarantees | What it does not |
|---|---|---|---|
| Git | A full 40-character commit SHA, or a protected tag | The same tree every time; a SHA is never re-resolved | That the commit was reviewed or signed (use source integrity) |
| Helm repository | An exact chart version | Same version name; Argo CD caches by version | That the publisher did not re-publish the same version with new content ([[04 - The Repo Server]] explains the 24-hour cache that hides this) |
| OCI | A `sha256:` digest | Byte-identical content | Who produced it |
| Kustomize remote base | `?ref=<SHA>` | The same base tree | Anything about the remote's owner |
| Container image | `image@sha256:...` | The same image | Who built it (use admission signature verification) |

Pinning and signing answer different questions. Pinning makes a deployment reproducible and stops silent changes; signing says who approved the thing you pinned. A strong setup does both: CI verifies and pins, Git records the pin in a signed commit, Argo CD verifies the commit, and admission verifies the images.

## Who can put content in front of the repo server

The repo server renders content from more people than the obvious ones:

| Who | How their content reaches the repo server |
|---|---|
| Writers of tracked repositories and refs | Commits and tags on what `targetRevision` resolves to |
| Chart and OCI publishers | Versions or tags that `targetRevision` resolves to |
| Owners of remote bases, dependencies and value-file hosts | Fetched during rendering |
| Plugin authors and whoever configures CMP sidecars | The plugin's commands run on every repository it claims |
| Users with `applications, get` on an existing Application | `GetManifestsWithFiles` (`argocd app diff --local --server-side-generate`) renders files the user uploads; two published advisories (GHSA-9v9p-x54c-58gc, GHSA-m3vr-7329-44ww) describe it as needing "only Application `get` on an existing Application", without write access to its repository |
| ApplicationSet generator inputs (SCM providers, pull requests) | Decide which repositories and revisions get rendered ([[08 - ApplicationSet Security]]) |

Every one of these is a path for content into a process that holds repository credentials and decides what the controller applies. That is why the repo server's isolation matters even when Git itself is well protected.

### Repo-server isolation as the last line

The repo server has no Kubernetes token, runs as non-root with a read-only root filesystem, puts each clone in a randomised, unlistable directory, rejects out-of-bounds symlinks, limits extracted sizes, times out every tool after 90 seconds and strips its paths from errors ([[04 - The Repo Server]]). Plugins run in sidecars that should not share the repo server's `/tmp` ([[07 - Config Management Plugins]]). Its gRPC port is protected by NetworkPolicy and, optionally, mTLS ([[01 - Argo CD Security Model and Hardening]]).

Published advisories show how often rendering itself has been the attack. Each one below turned tenant-controlled content into file reads, command execution or resource exhaustion inside the repo server, and each is fixed in the patched versions listed (as published on GitHub, fetched 2026-11-30):

| Advisory | Summary as published | Patched in |
|---|---|---|
| GHSA-63qx-x74g-jcr7 (CVE-2022-24348, high, 2022-02-03) | "Path traversal and dereference of symlinks when passing Helm value files" | 2.3.0, 2.2.4, 2.1.9 |
| GHSA-r9cr-hvjj-496v (CVE-2022-24730, high, 2022-03-23) | "Path traversal and improper access control allows leaking out-of-bound files from Argo CD repo-server" | 2.1.11, 2.2.6, 2.3.0 |
| GHSA-6gcg-hp2x-q54h (CVE-2022-24904, medium, 2022-05-18) | "Symlink following allows leaking out-of-bound manifests and JSON files from Argo CD repo-server" | 2.3.4, 2.2.9, 2.1.15 |
| GHSA-m3vr-7329-44ww (CVE-2026-113672, critical, 2026-10-07) | "A Jsonnet import can read files from the repo-server" | 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| GHSA-9v9p-x54c-58gc (CVE-2026-113708, critical, 2026-10-07) | "A Kustomize remote ref can run commands in the repo-server" | 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| GHSA-fw5c-w8rc-j7fx (CVE-2026-113709, critical, 2026-10-07) | "A Kustomize Helm config home can run commands in the repo-server" | 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| GHSA-w996-f2wq-x9c6 (medium, 2026-10-07) | "An oversized OCI manifest can exhaust repo-server memory" | 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 |
| GHSA-rq7v-q562-vwcq (high, 2026-11-20) | "Symlinks in a tar archive allow writing files outside the extraction directory" | 3.3.16, 3.4.11, 3.5.5, 3.6.0-rc3 |
| GHSA-v2hj-322q-6cg4 (medium, 2026-11-24) | "Helm release name is evaluated as a template, disclosing repo-server environment variables" | 3.6.3, 3.5.9, 3.4.15 |
| GHSA-rxm8-qc6h-3c8h (high, 2026-11-24) | "Helm chart home link allows stored XSS in the application details view" | 3.6.3, 3.5.9, 3.4.15 |

The lessons: repository content is code, whichever tool reads it; every enabled tool and global build option widens what that code can do; chart metadata reaches the UI, not just the cluster; and patch level is a supply-chain control. The full catalogue is in [[09 - Past Argo Advisories and What They Teach]], and the threat analysis in [[04 - Threat Model - Repo Server and Manifest Generation]].

## Argo CD's own supply chain

Argo CD is itself a link. Its container images "are signed by cosign using identity-based ('keyless') signing and transparency" (cosign is the Sigstore signing tool; keyless signing ties a signature to a CI identity instead of a long-lived key), and "A SLSA Level 3 provenance is generated using slsa-github-generator" for images, CLI binaries and the SBOM (software bill of materials) (`docs/operator-manual/signed-release-assets.md`). The docs' image check pins the signing workflow identity and the OIDC issuer:

```bash
cosign verify \
--certificate-identity-regexp https://github.com/argoproj/argo-cd/.github/workflows/image-reuse.yaml@refs/tags/v \
--certificate-oidc-issuer https://token.actions.githubusercontent.com \
--certificate-github-workflow-repository "argoproj/argo-cd" \
quay.io/argoproj/argocd:v2.11.3 | jq
```

Use the same check for the tag you install (the docs' example shows v2.11.3), resolve it to a digest, and deploy Argo CD by digest. CMP sidecar images, custom repo-server images with extra tools, and the Dex and Redis images belong in the same verification. The release and support process is in [[09 - Release Cadence, Support and Feature Maturity]].

## Example

Ravi's platform team signs every commit to the platform repository and wants production to deploy only signed history. A vendor-maintained configuration repository signs only its release tags. The `payments` project gets two policies and an explicit allow-list; nothing else may be a source.

```yaml
# Trusted public keys, one entry per key ID (docs/user-guide/source-integrity-git-gpg.md).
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
    (ASCII-armoured public key of the platform team's signing key)
    -----END PGP PUBLIC KEY BLOCK-----
  3B6D1A2F0E9C8B7A: |
    -----BEGIN PGP PUBLIC KEY BLOCK-----
    (ASCII-armoured public key of the vendor's release key)
    -----END PGP PUBLIC KEY BLOCK-----
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  description: Payments services, production
  sourceRepos:
    - https://git.example.com/platform/deploy.git
    - https://git.example.com/vendor/payments-config.git
  destinations:
    - name: prod
      namespace: payments
  clusterResourceWhitelist: []
  sourceIntegrity:
    git:
      policies:
        # Every commit since the last seal must be signed by the platform key.
        - repos:
            - url: "https://git.example.com/platform/*"
          gpg:
            mode: strict
            keys:
              - D56C4FCA57A46444
        # The vendor signs release tags only, so verify the tag that targetRevision names.
        - repos:
            - url: "https://git.example.com/vendor/*"
          gpg:
            mode: head
            keys:
              - 3B6D1A2F0E9C8B7A
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-prod
  namespace: argocd
spec:
  project: payments
  sources:
    - repoURL: https://git.example.com/platform/deploy.git
      targetRevision: refs/heads/main
      path: apps/payments/overlays/prod
    # An annotated, signed tag: in head mode the tag's own signature is verified.
    - repoURL: https://git.example.com/vendor/payments-config.git
      targetRevision: v4.2.0
      path: config
  destination:
    name: prod
    namespace: payments
```

> [!info] Built from
> `docs/user-guide/source-integrity.md` and `docs/user-guide/source-integrity-git-gpg.md` (policy format, modes, seal commits, `argocd-gpg-keys-cm` format) and the AppProject and Application CRDs at v3.6.3; both Argo resources were validated against the v3.6.3 CRDs. `D56C4FCA57A46444` is the key ID from the docs' policy example; `3B6D1A2F0E9C8B7A` is invented. The key blocks are placeholders, not real keys. The overlay is assumed to reference no remote bases; if it did, they would render unverified.

What happens: on each refresh the repo server checks out each source and verifies it against the one policy whose glob matches. A commit on `main` signed with an untrusted key, or an unsigned commit anywhere since the last seal, adds a `ComparisonError` such as `GIT/GPG: source 1 of 2: Failed verifying revision <sha> by '<author>': unsigned (key_id=)`, and the controller refuses to sync. If the vendor moves `v4.2.0` to a different commit and re-signs it with their key, the new tag verifies: `head` mode trusts the vendor's key, not a specific commit. Pin the vendor source to a SHA instead if you need both.

## Under the hood

The path of source integrity through the code, in the order it runs (all `argo-cd` at v3.6.3):

1. **Keyring at repo-server startup.** `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `NewCommand`: if `sourceintegrity.IsGPGEnabled()`, it logs `Initializing GnuPG keyring at ...`, calls `InitializeGnuPG`, then `SyncKeyRingFromDirectory` on the ConfigMap mount (`/app/config/gpg/source` by default) and logs `Loaded %d (and removed %d) keys from keyring`. `reposerver.StartGPGWatcher` (`reposerver/gpgwatcher.go`) re-syncs the keyring when the mounted files change.
2. **The controller sends the policy.** `controller/state.go`, `CompareAppState`, calls `GetRepoObjs(..., project.EffectiveSourceIntegrity(), project, true)`. `EffectiveSourceIntegrity` merges a legacy `signatureKeys` list into a `head` policy for `*` when needed. The policy travels in the `ManifestRequest` to the repo server.
3. **Cache before verification.** The repo server's manifest cache key includes the policy (`SourceIntegrity.CacheKey()`), so a cached response carries the result computed for that exact policy, and changing the policy forces regeneration ([[04 - The Repo Server]]).
4. **Verification in the operation.** `reposerver/repository/repository.go`, `runRepoOperation`, calls `sourceintegrity.VerifyGit(ctx, sourceIntegrity, gitClient, rev)` with the unresolved revision when there is one, so a tag name is recognised as a tag. `lookupGit` picks the single matching policy (`findMatchingGitPolicies`); `verify` calls `gitClient.LsSignatures` (deep for `strict`) and `describeProblems`, which reports at most 10 problems and squashes repeats of the same key.
5. **Result in the response.** The `SourceIntegrityCheckResult` is attached to the `ManifestResponse`. For multi-source Applications, `GetRepoObjs` calls `InjectSourceName`, which prefixes each problem with `source <name>` or `source <i> of <n>`.
6. **Comparison error.** Back in `CompareAppState`, `manifestInfo.SourceIntegrityResult.AsError()` turns problems into a `ComparisonError` condition with messages of the form `GIT/GPG: <problem>`, where a problem reads `Failed verifying revision %s by '%s': %s (key_id=%s)` with a result such as `unsigned`, `bad signature` or `signed with key not in keyring`, or `... signed with unallowed key (key_id=%s)`.
7. **Sync refused.** `controller/sync.go`, `SyncAppState`, stops with phase `Error` if the Application has any `ComparisonError` or `InvalidSpecError` condition, so nothing is applied.
8. **Other entry points.** `server/application/application.go`, `Sync`, rejects local manifests with `FailedPrecondition` when `HasCriteria` is true, and `CompareAppState` repeats the refusal "as a last resort". `controller/hydrator/hydrator.go` refuses to hydrate when a dry source needs verification and the response has no result or a failing one. The ApplicationSet Git generator passes the project's policy to `GetGitFiles` and `GetGitDirectories`.
9. **Where verification is absent.** `HasCriteria` returns false for Helm and OCI sources. `util/helm/cmd.go` has no `--verify` argument. `util/oci/client.go` skips non-content layers such as attestations. `applicationset/generators/oci.go`, `resolveSourceIntegrity`, returns nil.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `ComparisonError` with `GIT/GPG: Failed verifying revision ... signed with unallowed key (key_id=...)` | Signed by a key that is in the keyring but not in the policy's `keys` | Add the key ID to the policy, or re-sign; check whether a subkey's primary is listed |
| `ComparisonError` with `Failed verifying revision ...: unsigned` or `...: signed with key not in keyring` | Unsigned commit or tag, or a public key missing from `argocd-gpg-keys-cm` | Sign; add the public key; wait for the keyring sync, or restart the repo server if it stays out of sync |
| `strict` fails on old history after introducing signing | History before signing is unsigned | Push a signed seal commit with an `Argocd-gpg-seal:` trailer |
| Every source in one repository fails with "multiple (2) git source integrity policies found" | Two policy globs match the repository | Make the globs disjoint, using `!` exclusions |
| A Helm or OCI source deploys although a policy with `url: "*"` exists | Source integrity does not apply to Helm or OCI sources | Pin by version or digest and verify upstream; do not read the policy as covering them |
| `argocd app sync --local` fails with "Cannot use local manifests when source integrity is enforced" | Intended | Commit and push; sync from Git |
| A signed commit deploys content nobody reviewed | A remote base or dependency on a branch changed | Vendor or pin remote content to a SHA |
| Re-published chart under the same version not picked up, or picked up unexpectedly later | Version-keyed caches; no provenance check | Never re-publish versions; mirror and pin |
| After rotating a signing key, all syncs fail | Old key removed from the policy before a seal commit covered history (`strict`) | Seal with the new key, then remove the old one |
| Signed hydrated commits fail verification after a manual merge into the environment branch | The merge commit is signed by the merger, whose key is not trusted | Trust the merger's key too, or promote only through the hydrator ([[04 - Promotion Pipelines]]) |

## Debugging

- **Conditions.** `kubectl -n argocd get application payments-prod -o jsonpath='{.status.conditions}'` shows each `GIT/GPG:` problem, with `source <name>` or `source <i> of <n>` after the prefix for multi-source Applications.
- **Project policy.** `argocd proj source-integrity git policies list payments` lists the policies; `argocd proj get payments` shows the configured methods.
- **Keys.** `argocd gpg list` and `argocd gpg get <key-id>` show imported keys (RBAC `gpgkeys, get`). Inside a repo-server pod, `GNUPGHOME=/app/config/gpg/keys gpg --list-keys` shows the live keyring (from the docs' troubleshooting section).
- **Repo-server logs.** At startup, `Initializing GnuPG keyring at ...` and `Loaded N (and removed M) keys from keyring`. During rendering, `No git source integrity policies found for repo URL: ...` (info) means no policy matched that source, which is worth alerting on for repositories you expect to be covered. `multiple (N) git source integrity policies found for repo URL: ...` (warning) means overlapping globs. `SourceIntegrity criteria for git+gpg declared, but it is turned off by ARGOCD_GPG_ENABLED` means GnuPG is disabled. Legacy configuration produces `Creating project SourceIntegrity from legacy SignatureKeys specified in ... AppProject. Migrate them to SourceIntegrity.`
- **Check locally first.** `git verify-commit <sha>` and `git verify-tag <tag>` with the same public keys show what Argo CD will conclude; `git log --show-signature` walks history for `strict`.
- **Release artefacts.** `cosign verify` as in the docs, and `slsa-verifier verify-image` with `--source-uri github.com/argoproj/argo-cd` and the tag, before an upgrade.

## When to use which integrity control

| Situation | Use | Trade-off |
|---|---|---|
| Production repositories where tampering is a realistic threat | `sourceIntegrity` with `strict` and seal commits | Every committer needs a signing key; key rotation needs seal commits |
| Repositories where only releases are signed | `head` on signed annotated tags | Verifies the tag, not the history behind it; a re-pointed, re-signed tag passes |
| Helm charts from third parties | Mirror after verifying provenance, pin exact versions | A mirroring pipeline to run |
| OCI artifacts | Verify signatures in the promotion pipeline, pin digests | Argo CD itself cannot enforce it |
| Container images | Admission signature verification in every managed cluster; digests in manifests; Image Updater `imagesVerification` if it writes tags | An admission controller to operate per cluster |
| Remote bases and dependencies | Vendor them, or pin to SHAs and versions | Larger repositories; manual updates |
| Source Hydrator (Beta) output | Commit-server signing (Alpha) plus a policy on the hydrated branch | One cluster-wide signing key ([[08 - The Commit Server]]) |
| Argo CD's own images | cosign and SLSA verification, deploy by digest | Part of the upgrade checklist |

## Sources

- `argo-cd` `docs/user-guide/source-integrity.md` at v3.6.3
- `argo-cd` `docs/user-guide/source-integrity-git-gpg.md` at v3.6.3
- `argo-cd` `docs/user-guide/gpg-verification.md` at v3.6.3
- `argo-cd` `docs/operator-manual/security.md` ("Git & Helm Repositories") at v3.6.3
- `argo-cd` `docs/operator-manual/signed-release-assets.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/proposals/source-verification-policies.md` at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_proj_source-integrity.md` and `argocd_proj_source-integrity_git_policies.md` at v3.6.3
- `argo-cd` `util/git/client.go`, `GPGVerificationResult` values, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/source_integrity.go`, `SourceIntegrity`, `CacheKey`, `AsError`, `InjectSourceName`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `AppProject.EffectiveSourceIntegrity`, at v3.6.3
- `argo-cd` `manifests/crds/appproject-crd.yaml` (`sourceIntegrity` schema) at v3.6.3
- `argo-cd` `util/sourceintegrity/source_integrity.go`, `HasCriteria`, `VerifyGit`, `lookupGit`, `findMatchingGitPolicies`, `verify`, `describeProblems`, `gpgProblemMessage`, `IsGPGEnabled`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `runRepoOperation`, at v3.6.3
- `argo-cd` `reposerver/gpgwatcher.go`, `StartGPGWatcher`, at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `NewCommand`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, `GetRepoObjs`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, at v3.6.3
- `argo-cd` `controller/hydrator/hydrator.go` (dry source verification), at v3.6.3
- `argo-cd` `server/application/application.go`, `Sync`, `GetManifestsWithFiles`, at v3.6.3
- `argo-cd` `applicationset/generators/oci.go`, `resolveSourceIntegrity`, at v3.6.3
- `argo-cd` `util/helm/cmd.go` at v3.6.3
- `argo-cd` `util/oci/client.go` (layer handling) at v3.6.3
- `argocd-image-updater` `docs/configuration/images.md` ("Image Signature Verification") at v1.5.1
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30): GHSA-63qx-x74g-jcr7, GHSA-r9cr-hvjj-496v, GHSA-6gcg-hp2x-q54h, GHSA-m3vr-7329-44ww, GHSA-9v9p-x54c-58gc, GHSA-fw5c-w8rc-j7fx, GHSA-w996-f2wq-x9c6, GHSA-rq7v-q562-vwcq, GHSA-v2hj-322q-6cg4, GHSA-rxm8-qc6h-3c8h, each at https://github.com/argoproj/argo-cd/security/advisories/<ID>

## Key takeaways

- Argo CD deploys whatever its sources say; write access to anything it reads is deploy access.
- At v3.6.3 the one cryptographic check is GnuPG signatures on Git commits and tags, configured per AppProject in `sourceIntegrity` with `head` or `strict` modes and seal commits. It is Git-only, not available in the UI, and replaces the deprecated `signatureKeys`.
- A failed check becomes a `ComparisonError`, and the controller refuses to sync; local syncs are refused while a policy applies.
- Helm provenance, OCI signatures and container image signatures are not verified by Argo CD; use mirrors with provenance checks, signature verification in promotion pipelines, Image Updater's cosign verification and admission controllers.
- Remote bases, dependencies and value-file URLs render unverified content from a verified commit; vendor or pin them.
- Pinning gives reproducibility, signing gives provenance; you need both.
- The repo server renders content from many parties, and its advisory history shows that repository content is code; patch level and disabled tools are supply-chain controls.

## Common misconceptions

- **"Source integrity protects my Helm charts."** It skips Helm and OCI sources entirely at v3.6.3.
- **"A signed commit means a reviewed commit."** It means someone with a trusted key signed it. Reviews are enforced by the Git server's branch protection, not by the signature.
- **"`strict` mode verifies everything that renders."** It verifies the commit history of the checked-out repository, not remote bases, dependencies or value files fetched during rendering.
- **"Pinning to an OCI digest proves where the artifact came from."** It proves which bytes you get, not who produced them.
- **"Argo CD checks image signatures because the images are in my manifests."** Argo CD never pulls images; the kubelet does, after admission.
- **"Only people with Git write access can make the repo server render content."** Plugins, remote content owners, generator inputs and, as published advisories note, users with `get` through `GetManifestsWithFiles` can all supply content.

## Self-check questions

1. What exactly does `head` verify for a branch, a commit SHA and an annotated tag?
2. Two policies, `https://git.example.com/*` and `https://git.example.com/platform/*`, both apply to the platform repository. What happens, and why was it designed that way?
3. A project has a policy with `url: "*"` and `mode: strict`. Which of an Application's three sources (Git, Helm repository, OCI) are verified?
4. Why does a signed, reviewed commit not guarantee what gets deployed when it contains a kustomization with remote bases?
5. Where should container image signatures be verified in an Argo CD setup, and why not in Argo CD?
6. What does a seal commit attest, and when do you need one?
7. Name three published advisories that turned repository content into effects inside the repo server, and the lesson they share.

> [!success]- Answers
> 1. For a branch name or a reference like `HEAD`, and for a commit SHA, the commit's own GnuPG signature. For an annotated tag, the tag's signature (made with `git tag -s`), not the commit's.
> 2. Both match, so `lookupGit` returns a check that always fails for every source from that repository, with "multiple (2) git source integrity policies found". It fails closed so that a configuration mistake does not silently disable verification. Fix it with a `!` exclusion in the broader policy.
> 3. Only the Git source. `HasCriteria` skips sources that are Helm or OCI.
> 4. The repo server verifies only the checked-out commit. Kustomize then fetches the remote bases at render time from their own repositories and refs; if a base is pinned to a branch, its current content renders, whoever changed it.
> 5. In an admission controller in each managed cluster (and, for automated tag updates, in Image Updater before write-back). Argo CD never pulls or inspects images; the kubelet pulls them after the API server admits the Pod.
> 6. That all ancestor commits were either signed by a trusted key or reviewed and accepted by the sealer. You need one when introducing signing to a repository with unsigned history, when merging unsigned external contributions, and when retiring or rotating keys, so that `strict` mode can stop walking at the seal.
> 7. For example GHSA-m3vr-7329-44ww (Jsonnet import read files), GHSA-9v9p-x54c-58gc (Kustomize remote ref ran commands), GHSA-rq7v-q562-vwcq (tar symlinks wrote outside the extraction directory). Shared lesson: repository content is code for whichever tool reads it, so limit the tools enabled, keep the repo server isolated, and patch promptly.

## Exercises

1. Read `findMatchingGitPolicies` and `repoMatches` in `util/sourceintegrity/source_integrity.go`. Predict which policy applies for five repository URLs of your choice against a set of globs with `!` exclusions, then design globs for your own organisation with no overlaps.
2. Take one production Application and list every link in its supply chain, as in the table at the top of this chapter. For each, write who can change it and what verifies it today.
3. Design a migration for a repository with years of unsigned history to `strict` mode: where the first seal commit goes, who holds keys, and how you rotate a key a year later without failing every sync.
4. Read the description of GHSA-v2hj-322q-6cg4 on GitHub and explain in your own words how a Helm release name became a template. Which Application fields would you now treat as code?
5. Write the admission policy requirements (not the YAML) for verifying images in your managed clusters: which identities or keys, which namespaces, and what happens to images Argo CD syncs that fail verification.

## What changed in your mental model?

Before: Argo CD deploys from Git, so protecting Git protects production. After: what Argo CD deploys is assembled from many links (commits, charts, OCI artifacts, remote bases, dependencies, plugins, images), and Argo CD verifies exactly one of them cryptographically: GnuPG signatures on the checked-out Git commits, per project policy. Everything else needs pinning, vendoring, upstream verification or admission control, and the repo server, which renders content from many parties, needs isolation and prompt patching because its content is code.

## Can you explain this to a teammate?

A teammate says "we turned on source integrity, so our supply chain is covered". In two minutes, explain what it verifies, which of their sources it skips, what a remote base does to the guarantee, and which two other controls they need for images.

## Red-team this design

> A team enables `sourceIntegrity` with one policy, `url: "*"`, `mode: head`, trusting GitHub's web-flow key and the personal keys of all forty engineers. Production Applications track `main`. The overlay pulls a shared base from `github.com/example/bases//web?ref=main`, and the chart for the database comes from a public Helm repository at version `~15.0`. Images are referenced by tag. To speed up deliveries, the CI system pushes directly to `main` with its own signing key, also trusted.

What can go wrong?

> [!success]- Discussion
> - **GitHub web-flow key trusted:** any commit made in GitHub's web interface by anyone with write access verifies. The signature no longer narrows who can deploy.
> - **Forty personal keys:** forty deploy credentials; one stolen laptop key is enough. Use fewer, hardware-backed keys and require reviews on the Git server.
> - **`head` on a branch:** only the tip is checked, so an unsigned commit followed by a signed one passes. Use `strict` with a seal commit.
> - **Remote base on `main`:** renders unverified content from another repository; whoever controls that branch controls production. Vendor or pin to a SHA.
> - **Version range on a public chart:** a new matching release is picked up without review, and Helm sources are not covered by source integrity at all. Mirror after verifying provenance and pin an exact version.
> - **Image tags:** a re-pointed tag deploys different code under the same manifest. Use digests and admission signature verification.
> - **CI pushes signed commits to `main`:** the CI key becomes the easiest way to deploy anything; anyone who can influence CI can deploy. Have CI open reviewed pull requests, and scope its key to the paths or repositories it should change.

## Common interview and system-design question

*"How do you make sure that what a GitOps controller deploys is what your team approved?"* A strong answer maps the chain (commit, chart or artifact, remote content, images, the controller itself) and assigns a control to each link: protected branches and required reviews on the Git server; signed commits verified by the controller (in Argo CD, AppProject `sourceIntegrity` with `strict` mode and seal commits); exact versions and digests for charts and artifacts, verified upstream because Argo CD does not check Helm provenance or OCI signatures; vendored or SHA-pinned remote content; image digests and admission-time signature verification; and verified releases of the controller. It notes that a signature proves key possession, not review, and that the rendering service must be isolated and patched because repository content is executed by templating tools. Strong candidates mention the fail-closed handling of overlapping policies and that local syncs are refused while integrity is enforced.

## What to build next

Do exercise 2 for one real production Application: the gaps are usually a remote base, a chart version range and image tags. Then read [[03 - Threat Model - Argo CD Control Plane]], the first of the threat models, which uses this chapter and [[01 - Argo CD Security Model and Hardening]] as its control catalogue.

**Next:** [[03 - Threat Model - Argo CD Control Plane]]
