#argocd #operations #supply-chain

# Release cadence, support and feature maturity

> [!abstract] What you will learn
> - How Argo CD ships: four minor releases a year, each preceded by a seven-week release-candidate period, with patch releases as needed, and how well the published schedule matched the actual release dates.
> - Which versions get fixes: the three most recent minor versions, what "end of life" means in practice, and why some fixes still reach older lines on a best-effort basis.
> - How to compute the support window of the version you run, using v3.6.3 as the worked case.
> - What Alpha, Beta and Stable mean for Argo projects, which Argo CD features carry which label at v3.6.3, and how each is switched on.
> - How dependency upgrades (Helm, Kustomize, git) are handled inside a supported line, which Kubernetes versions each Argo CD line is tested against, and how to verify release artifacts.
> - How to turn all of this into an upgrade policy: a calendar, a feature inventory and a reading list per upgrade.

## The problem

Ravi's platform runs Argo CD v3.6.3. His security team asks three questions: until when will this version get security fixes, which features in use carry no compatibility guarantee, and how often must the platform team plan an upgrade. Asha's team asks a fourth: can they turn on the Source Hydrator in production.

None of these answers lives in the code. They live in the project's release process, its security policy and its feature-maturity page, all versioned inside the repository, plus the actual release history on GitHub. This chapter collects them, checks the plan against what really happened, and shows how to turn them into an operating policy. The mechanics of performing an upgrade and the breaking changes of each version are in [[02 - Upgrades and Breaking Changes]].

## The release cycle

The release process document defines the cadence (`docs/developer-guide/release-process-and-cadence.md` at v3.6.3):

- **Minor releases** (for example v3.6.0): "A minor Argo CD release occurs four times a year, once every three months." The target dates are the first Tuesday of February, May, August and November, "shifted slightly to accommodate holidays".
- **Release candidates (RCs)**: "The first RC is released seven weeks before the scheduled GA date. This effectively means that there is a seven-week feature freeze." GA (general availability) is the final release.
- **Patch releases** (for example v3.6.3): "on an as-needed basis".
- **Feature acceptance**: a feature must be merged, with passing tests, documentation and, if needed, an upgrade note, before the RC date, or it waits for the next minor release. Large features need a merged proposal first.

```mermaid
flowchart LR
    D["Development on master"] --> RC1["RC1: 7 weeks before GA, feature freeze"]
    RC1 --> RCN["Further RCs: fixes only"]
    RCN --> GA["GA vX.Y.0"]
    GA --> P["Patch releases vX.Y.1, vX.Y.2 ..."]
    P -.->|"three minor releases later"| EOL["End of life: no more fixes"]
```

### Plan versus reality

The document carries a schedule table. The GitHub releases list (read 2026-11-30 through the GitHub releases API) shows how closely the project kept to it for the v3 lines:

| Line | Planned RC1 | Actual RC1 | Planned GA | Actual first GA release | Last patch so far (date) |
|---|---|---|---|---|---|
| v3.0 | Mar 17, 2025 | 2025-03-17 | May 6, 2025 | v3.0.0, 2025-05-06 | v3.0.23 (2026-01-22) |
| v3.1 | Jun 16, 2025 | 2025-06-23 | Aug 4, 2025 | v3.1.0, 2025-08-13 | v3.1.16 (2026-05-05) |
| v3.2 | Sep 15, 2025 | 2025-09-16 | Nov 3, 2025 | v3.2.0, 2025-11-04 | v3.2.12 (2026-05-13) |
| v3.3 | Dec 15, 2025 | 2025-12-15 | Feb 2, 2026 | v3.3.0, 2026-02-02 | v3.3.19 (2026-11-02) |
| v3.4 | Mar 16, 2026 | 2026-03-16 | May 5, 2026 | v3.4.1, 2026-05-06 | v3.4.15 (2026-11-24) |
| v3.5 | Jun 16, 2026 | 2026-06-16 | Aug 4, 2026 | v3.5.0, 2026-08-04 | v3.5.9 (2026-11-24) |
| v3.6 | Sep 15, 2026 | 2026-09-16 | Nov 3, 2026 | v3.6.0, 2026-11-03 | v3.6.3 (2026-11-24) |

Dates are the GitHub release `published_at` values in UTC. The project's own caveat holds: "Actual release dates might differ from the plan by a few days". The largest slip in the v3 era was v3.1, nine days late.

> [!info] There is no v3.4.0 release
> The tag `v3.4.0` exists in the repository, but GitHub has no release for it. The v3.4.1 release notes say: "This release is the first one in the 3.4 series, although it is not named `3.4.0`." Automation that assumes every line starts at `.0` (an image mirror, a version-pinning bot) needs to handle this.

Patch releases for all supported lines often ship together. On 2026-11-24, for example, v3.6.3, v3.5.9 and v3.4.15 were published within about an hour of each other, and the same pattern appears on 2026-11-18 and 2026-11-02. Release cadence for patches is therefore roughly every one to three weeks in practice, but nothing in the policy promises that.

### What is planned next

The schedule at v3.6.3 lists v3.7 (RC1 Tuesday, Dec. 15, 2026, GA Tuesday, Feb. 2, 2027), v3.8 (GA Tuesday, May. 4, 2027), v3.9 (GA Tuesday, Aug. 3, 2027) and v4.0 (RC1 Tuesday, Sep. 14, 2027, GA Tuesday, Nov. 2, 2027). These are plans written into the document, not commitments. A major version (v4.0) is where the upgrading overview says "backward incompatible behavior changes" belong (`docs/operator-manual/upgrading/overview.md`).

## Which versions are supported

Two documents state the policy, consistently:

- The release process: "Only the three most recent minor versions are eligible for patch releases. Versions older than the three most recent minor versions are considered EOL and will not receive bug fixes or security updates." EOL means end of life.
- The security policy (`SECURITY.md` at v3.6.3, "Version: v1.5 (2023-03-06)"): "We currently support the last 3 minor versions of Argo CD with security and bug fixes." It adds two qualifications. "Prior releases might receive critical security fixes on best effort basis, however, it cannot be guaranteed". And for very intrusive fixes with a workaround, the project "may decide to provide a forward-fix only", released in the next minor version rather than backported.

So support moves on a fixed rhythm: when a new minor version reaches GA, the oldest of the three supported lines drops out. The history matches. v3.6.0 was published on 2026-11-03; the last v3.3 patch, v3.3.19, appeared the day before, and none followed. v3.2.0 was published on 2025-11-04, and v2.14.21 appeared the same day as the last v2.14 release.

### Best-effort fixes in practice

The "best effort" clause is real but not something to plan around. Advisory GHSA-786q-9hcg-v9ff (CVE-2025-55190, "Project API Token Exposes Repository Credentials", critical, published 2025-09-04) lists patched versions v3.1.2, v3.0.14, v2.14.16 and v2.13.9. On that date the supported lines were v3.1, v3.0 and v2.14, so v2.13.9 was already a best-effort backport. The release notes of v2.12.13, published 2025-09-08, also list "fix(security): repository.GetDetailedProject exposes repo secrets", although the advisory does not name that version. Older lines received this one critical fix; they did not receive the webhook denial-of-service fixes published three weeks later (for example GHSA-f9gq-prrc-hrhc, CVE-2025-59531), whose patched versions are only 2.14.20, 3.0.19, 3.1.8 and 3.2.0-rc2. Running an EOL line means accepting that you may or may not get the next fix.

### Working out your window

The rule gives a simple formula: version vX.Y is supported until vX.(Y+3).0, or the equivalent next-major release, reaches GA.

| Line | GA (actual) | Supported until (planned GA of the release that ends it) |
|---|---|---|
| v3.4 | 2026-05-06 (v3.4.1) | v3.7 GA, planned Feb. 2, 2027 |
| v3.5 | 2026-08-04 | v3.8 GA, planned May 4, 2027 |
| v3.6 | 2026-11-03 | v3.9 GA, planned Aug. 3, 2027 |

Every line therefore gets roughly nine months of fixes from its own GA. A platform that wants to stay supported must complete at least one minor upgrade every three months on average, or a jump of up to two minor versions every six months. Because each minor version may need manual steps, a jump of two minors means reading two upgrade notes (`docs/operator-manual/upgrading/overview.md`: "please make sure to check upgrading details in both" for a multi-minor jump). Read how to do that safely in [[02 - Upgrades and Breaking Changes]].

> [!question] Verify against current documentation
> The planned dates above come from the schedule table at v3.6.3. Check the current `release-process-and-cadence.md` and the GitHub releases list before committing an upgrade date to an audit or contract.

## Versioning promises

The upgrading overview defines "semver-like versioning" (semver: semantic versioning, where the three numbers signal major, minor and patch changes):

- "The patch release does not introduce any breaking changes."
- "The minor release might introduce minor changes with a workaround."
- "The major release introduces backward incompatible behavior changes."

In practice minor releases carry changes that matter. The v3.4.1 release notes, for example, warn that ApplicationSets using cluster generators that select clusters by Kubernetes version must switch to the `argocd.argoproj.io/kubernetes-version` label in `vMajor.Minor.Patch` format. Each minor upgrade has its own page under `docs/operator-manual/upgrading/` (at v3.6.3, from `1.0-1.1.md` up to `3.5-3.6.md`). Treat every minor upgrade as a change that needs reading, and every patch upgrade as a change that needs testing.

## Dependencies and tested platforms

### Bundled tools

The repo server ships Helm, Kustomize, git and git-lfs, and their versions change what your manifests render to ([[04 - Helm in Argo CD]], [[03 - Kustomize in Argo CD]]). At v3.6.3, `hack/tool-versions.sh` pins `HELM_VERSION=4.3.2`, `KUSTOMIZE_VERSION=5.8.3` and `GIT_LFS_VERSION=3.8.1`; the git package is pinned in the Dockerfiles. The security policy limits how these move inside a supported line: "we will only upgrade to new patch versions within the same minor version series within a supported Argo CD version". A new Helm or Kustomize *minor* version therefore arrives only with a new Argo CD minor version, which is one more reason to read upgrade notes. `argocd version` prints the server's Helm, Kustomize, kubectl and Jsonnet versions, so you can record them per environment.

For dependency vulnerabilities the release process adds: "CVEs in dependencies will be patched for all supported versions if the CVE is applicable and is assessed by Snyk to be of high or critical severity." Snyk is the commercial vulnerability scanner the project uses. The security policy asks users not to open issues for raw scanner findings and to describe "how the vulnerability is exploitable in the context of Argo CD" if they want a dependency bumped.

### Kubernetes versions

`docs/operator-manual/tested-kubernetes-versions.md` at v3.6.3:

| Argo CD version | Kubernetes versions |
|---|---|
| 3.6 | v1.37, v1.36, v1.35, v1.34 |
| 3.5 | v1.36, v1.35, v1.34, v1.33 |
| 3.4 | v1.35, v1.34, v1.33, v1.32 |

The page is only this table; it does not say whether "tested" means the cluster Argo CD runs in, the clusters it manages, or both. The safe reading for a fleet is to keep both the hosting cluster and every managed cluster inside the range of the Argo CD line in use, and to plan Kubernetes upgrades across the fleet with that range in mind ([[01 - Cluster Management and Credentials]]).

### Verifying what you install

Each release is signed and attested (`docs/operator-manual/signed-release-assets.md` at v3.6.3). Container images are signed with cosign keyless signing, and "A SLSA Level 3 provenance is generated using slsa-github-generator" for images, CLI binaries (`argocd-cli.intoto.jsonl`) and the SBOM (`argocd-sbom.intoto.jsonl` with `sbom.tar.gz`). SLSA (Supply-chain Levels for Software Artifacts) is a framework that describes how trustworthy a build's provenance is; an SBOM (software bill of materials) lists what the artifact contains. Verifying the image digest and provenance before rollout, and pinning images by digest, closes the gap between "we chose v3.6.3" and "we run what the project built" ([[02 - Supply Chain and Source Integrity]]).

## Feature maturity

Argo projects classify features by maturity using a shared definition (`community/feature-status.md` in the `argoproj/argoproj` repository, read 2026-11-30):

| Status | Definition (quoted) | What it means for you |
|---|---|---|
| Alpha | "a feature is in its early stage and is considered as experimental, which means that it can be removed from future releases." "Usually behind feature flags disabled by default." | May disappear. Removal can leave resources in an unexpected state |
| Beta | "common use cases are functional, but there are known uncovered edge cases." "May not be backwards compatible with previous releases of the feature while in this status." | Works for common cases, may change shape between minor versions |
| Stable | "tested and validated with various use cases, are considered mature, and are expected to be backwards compatible." | The default for anything not labelled |

The promotion rules matter for planning: an Alpha feature that is not promoted "will eventually be removed from the code base"; a Beta feature that fails promotion "could eventually be removed ... followed by at least one release deprecation period"; and removing a Stable feature requires "a deprecation period of at least two releases". The definition also says that "if a feature is not introduced with a particular status, it is assumed to be stable".

Argo CD's own page adds a warning: "Alpha and Beta features do not guarantee backward compatibility and are subject to breaking changes in the future releases. It is highly suggested for Argo users not to rely on these features in production environments, especially if you do not have control over the Argo CD upgrades." It also warns that "removal of Alpha features may modify your resources to an unpredictable state after Argo CD is upgraded" (`docs/operator-manual/feature-maturity.md` at v3.6.3).

### Non-stable features at v3.6.3

| Feature | Introduced | Status | Switched on by | Default in code at v3.6.3 | Chapter |
|---|---|---|---|---|---|
| AppSet Progressive Syncs | v2.6.0 | Beta | `applicationsetcontroller.enable.progressive.syncs` / `ARGOCD_APPLICATIONSET_CONTROLLER_ENABLE_PROGRESSIVE_SYNCS` | `false` | [[07 - Progressive Syncs]] |
| Proxy Extensions | v2.7.0 | Beta | `server.enable.proxy.extension` / `ARGOCD_SERVER_ENABLE_PROXY_EXTENSION`, plus `extension.config` in `argocd-cm` | `false` | [[03 - UI Extensions and Proxy Extensions]] |
| Skip Application Reconcile | v2.7.0 | Alpha | Annotation `argocd.argoproj.io/skip-reconcile` | Off unless annotated | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| Cluster Sharding: round-robin | v2.8.0 | Alpha | `controller.sharding.algorithm: round-robin` | `legacy` | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |
| Dynamic Cluster Distribution | v2.9.0 | Alpha | `ARGOCD_ENABLE_DYNAMIC_CLUSTER_DISTRIBUTION` (and `ARGOCD_CONTROLLER_HEARTBEAT_TIME`) | `false` | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |
| Cluster Sharding: consistent-hashing | v2.12.0 | Alpha | `controller.sharding.algorithm: consistent-hashing` | `legacy` | [[04 - Controller Sharding and Dynamic Cluster Distribution]] |
| Service Account Impersonation | v2.13.0 | Beta | `application.sync.impersonation.enabled` in `argocd-cm`; AppProject `spec.destinationServiceAccounts` | `false` (only the string `"true"` enables it) | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| Source Hydrator | v2.14.0 | Beta | `hydrator.enabled` / `ARGOCD_HYDRATOR_ENABLED` on controller and API server; Application `spec.sourceHydrator` | `false` | [[09 - The Source Hydrator]] |
| ApplicationSet Web UI | v3.5.0 | Alpha | Nothing: the views are part of the Web UI at `/applicationsets` (`docs/user-guide/application-set-ui.md`) | Present | [[01 - ApplicationSet Controller Architecture]] |

The defaults were checked in code: `env.ParseBoolFromEnv(..., false)` for the progressive-syncs, proxy-extension, dynamic-distribution and hydrator flags in the respective `cmd/` packages; `DefaultShardingAlgorithm = LegacyShardingAlgorithm` (`"legacy"`) in `common/common.go`; `argoCDCM.Data[impersonationEnabledKey] == "true"` in `util/settings/settings.go`. Note one difference from the shared definition: Beta features are "usually enabled by default" there, but every Beta feature in Argo CD at v3.6.3 is off until you enable it. So is every Alpha feature except the ApplicationSet Web UI, which is simply part of the UI and whose page warns that "the look, behavior, and APIs it consumes may change in future releases or be removed in backwards-incompatible ways". Enabling any of the others is a deliberate decision you can inventory.

The page also lists the unstable *fields*: `metadata.annotations[argocd.argoproj.io/skip-reconcile]` and `spec.sourceHydrator.*` on Applications, `spec.destinationServiceAccounts.*` on AppProjects, and `spec.strategy.*` and `status.applicationStatus.*` on ApplicationSets. These fields are in the CRDs whether or not the feature is enabled, so a manifest that uses them is accepted by Kubernetes even on an instance where the feature is off. Validation passing says nothing about maturity.

> [!warning] Status labels are per version
> Maturity changes between releases, and the "Since" version in the docs refers to when the status changed, not when the feature appeared (the shared definition: "'Since' relates to the version that changed the status"). Re-read `feature-maturity.md` at the version you upgrade to; a feature you rely on may have been promoted, changed shape, or been removed.

## Example

Ravi turns the documents into a one-page policy for his v3.6.3 platform. First, the feature inventory: he greps the platform's Git repository for every flag in the maturity table. The instance's `argocd-cmd-params-cm` shows two Beta features and one Alpha feature in use:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cmd-params-cm
    app.kubernetes.io/part-of: argocd
data:
  # Beta since v2.14.0: Source Hydrator, used by team-asha only
  hydrator.enabled: "true"
  # Beta since v2.6.0: progressive syncs for the guestbook ApplicationSet
  applicationsetcontroller.enable.progressive.syncs: "true"
  # Alpha since v2.12.0: chosen to reduce shard rebalancing
  controller.sharding.algorithm: consistent-hashing
```

The comments use the "Introduced" column of the maturity page. Then the policy:

| Item | Decision | Source |
|---|---|---|
| Current line | v3.6, supported until v3.9 GA (planned 2027-08-03) | Release process, schedule table |
| Upgrade rhythm | One minor upgrade per quarter, starting four to six weeks after each GA, after at least one patch release | Cadence; history of frequent early patches (v3.6.0 to v3.6.3 in three weeks) |
| Patch upgrades | Within two weeks of release in staging, then prod | Patch releases carry security fixes |
| Before each minor upgrade | Read `upgrading/<from>-<to>.md`, re-read `feature-maturity.md` at the target version, diff `hack/tool-versions.sh` | Upgrading overview, maturity page, dependency policy |
| Alpha features | Allowed only with a named owner and a rollback plan; `consistent-hashing` documented with how to return to `legacy` | Maturity page warning |
| Beta features | Allowed, recorded in the inventory, tested in staging on every upgrade | Shared definition of Beta |
| Kubernetes upgrades | Keep every managed cluster within the tested range of the Argo CD line in use | Tested Kubernetes versions |
| Release verification | Verify image signatures and provenance, pin by digest | Signed release assets |
| Security advisories | Subscribe to the repository's GitHub security advisories | `SECURITY.md` |

Asha's question about the Source Hydrator is now answered by the policy: allowed as Beta, recorded in the inventory, tested on every upgrade, with the expectation that its fields may change between minor versions ([[09 - The Source Hydrator]]).

> [!info] Built from
> `docs/developer-guide/release-process-and-cadence.md`, `SECURITY.md`, `docs/operator-manual/feature-maturity.md`, `docs/operator-manual/tested-kubernetes-versions.md`, `docs/operator-manual/upgrading/overview.md`, `docs/operator-manual/signed-release-assets.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml` and `hack/tool-versions.sh` at v3.6.3; the argoproj feature-status definition (read 2026-11-30); the GitHub releases list and advisories for `argoproj/argo-cd` (read 2026-11-30). The ConfigMap is illustrative; the policy is one reasonable reading of the documents, not a project recommendation.

## Under the hood

Release policy is not code, but a few pieces of code make it observable and enforceable. All paths are in `argo-cd` at v3.6.3.

1. **The version string.** `VERSION` in the repository root contains `3.6.3`. The `Makefile` injects it with `-X ${PACKAGE}.version=${VERSION}` into the binaries, and `GetVersion` in `common/version.go` builds the reported version, treating a build as an official release only "if we have a clean tree state and the current commit is tagged".
2. **Reporting it.** `NewVersionCmd` in `cmd/argocd/commands/version.go` prints the client version and, unless `--client`, the server's version together with the bundled Kustomize, Helm, kubectl and Jsonnet versions. The controller exports the gauge `argocd_info` with a `version` label (`controller/metrics/metrics.go`), which lets a dashboard show the running version of every instance ([[03 - Argo CD Metrics and Alerting]]).
3. **Client compatibility.** The API server accepts CLI clients matching `">= " + common.MinClientVersion`, and `MinClientVersion` is `"1.4.0"` (`server/server.go`, `common/common.go`), so the server does not enforce matching versions ([[08 - CI Integration and the argocd CLI]]).
4. **Feature flags.** Each non-stable feature listed above is gated by a flag or setting that defaults to off in code, as listed in the maturity table. The CRDs contain the unstable fields regardless, so the gate is in the controllers, not in Kubernetes validation.
5. **Tool pins.** `hack/tool-versions.sh` pins the production binaries, with Renovate (a dependency-update bot) comments that open pull requests labelled `production-binary`; the release process asks that these be reviewed before each minor release.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A security advisory lists no patched version for your line | Your line is EOL; fixes go to the three newest minor versions only | Upgrade to a supported line; do not count on best-effort backports |
| Upgrade automation fails looking for `v3.4.0` | That line's first release is v3.4.1; no GitHub release exists for `v3.4.0` | Resolve "latest patch of a line" from the releases list, not by assuming `.0` |
| Manifests render differently after a minor upgrade | Bundled Helm or Kustomize minor version changed with the Argo CD minor | Diff `hack/tool-versions.sh` between versions; render both with `argocd app manifests` before upgrading |
| A Beta field's behaviour changed after upgrade | Beta features carry no compatibility guarantee | Keep an inventory; read the upgrade note and the feature's page at the target version |
| Resources in an odd state after an upgrade removed an Alpha feature | The maturity page warns that Alpha removal may modify resources unpredictably | Turn the feature off and return to the stable path before upgrading |
| A manifest using `spec.sourceHydrator` is accepted but nothing happens | The field is in the CRD, but `hydrator.enabled` is off | Enable the feature deliberately, or remove the field |
| Platform stuck two or more minors behind | Upgrades skipped for half a year or more | Plan quarterly upgrades; when jumping, read every intermediate upgrade note |
| A managed cluster behaves oddly after its Kubernetes upgrade | Version outside the tested range of your Argo CD line | Keep clusters inside the tested range, or upgrade Argo CD first |
| Scanner reports dozens of CVEs in the image | Raw scanner results include findings that do not affect Argo CD | Triage exploitability first; the security policy asks for that before opening issues |

## Debugging

- **What version runs where?** `argocd version` (client and server, with tool versions); `argocd_info{version=...}` per instance in Prometheus; the image tag or digest on the `argocd-server`, `argocd-repo-server` and `argocd-application-controller` workloads.
- **Is my line still supported?** Compare your minor version with the three newest minor releases on the GitHub releases page. If three newer minors have reached GA, you are EOL.
- **Which fixes am I missing?** The GitHub security advisories for `argoproj/argo-cd` list affected and patched versions per line. Compare with your exact version, not only the minor.
- **Which non-stable features are on?** Search `argocd-cmd-params-cm`, `argocd-cm` and the controller and server environment for the flags in the maturity table; search Applications, AppProjects and ApplicationSets for the unstable fields.
- **What changes in the next upgrade?** The `upgrading/<from>-<to>.md` page, the release notes, and a diff of `hack/tool-versions.sh` and `feature-maturity.md` between the two tags.

## When to use what

| Situation | Do this | Why |
|---|---|---|
| Choosing a version for a new install | The newest minor line, at its latest patch | Longest remaining support window |
| A new minor was released this week | Wait for at least one patch, then upgrade staging | The early patches of a line often come quickly |
| Running an EOL line | Upgrade, reading each intermediate upgrade note | No guaranteed fixes |
| Considering an Alpha feature in production | Only with an owner, a rollback plan, and control over upgrade timing | May be removed, possibly leaving resources in an unexpected state |
| Considering a Beta feature in production | Acceptable for common use cases, with an inventory and upgrade testing | Works for common cases but may change |
| Need a feature that is not yet released | Wait for the minor release that ships it; do not run RCs in production | RCs are for testing during the feature freeze |
| Audit asks for a support statement | Cite `SECURITY.md` and the release process, with the planned dates labelled as plans | Both documents are versioned with the code |

## Sources

- `argo-cd` `docs/developer-guide/release-process-and-cadence.md` at v3.6.3
- `argo-cd` `SECURITY.md` at v3.6.3 (policy version v1.5, 2023-03-06)
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/operator-manual/tested-kubernetes-versions.md` at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/overview.md` at v3.6.3
- `argo-cd` `docs/operator-manual/signed-release-assets.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `hack/tool-versions.sh`, `VERSION` and `Makefile` at v3.6.3
- `argo-cd` `common/version.go` (`GetVersion`) and `common/common.go` (`MinClientVersion`, `DefaultShardingAlgorithm`, `EnvEnableDynamicClusterDistribution`) at v3.6.3
- `argo-cd` `cmd/argocd/commands/version.go` (`NewVersionCmd`) at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` at v3.6.3: feature flag defaults
- `argo-cd` `util/settings/settings.go` at v3.6.3: `impersonationEnabledKey`
- `argo-cd` `controller/metrics/metrics.go` at v3.6.3: `argocd_info`
- argoproj community feature status definition: https://github.com/argoproj/argoproj/blob/main/community/feature-status.md (read 2026-11-30)
- GitHub releases for argoproj/argo-cd: https://github.com/argoproj/argo-cd/releases and `https://api.github.com/repos/argoproj/argo-cd/releases` (read 2026-11-30), including the v3.4.1, v3.3.19, v2.14.21 and v2.12.13 release notes
- GitHub security advisories for argoproj/argo-cd: https://github.com/argoproj/argo-cd/security/advisories (read 2026-11-30): GHSA-786q-9hcg-v9ff (CVE-2025-55190), GHSA-f9gq-prrc-hrhc (CVE-2025-59531)

## Key takeaways

- Argo CD ships a minor release every quarter (first Tuesday of February, May, August, November), each after a seven-week RC period, plus patches as needed. The v3 history kept close to the plan.
- Only the three newest minor versions get bug and security fixes. A line is supported for roughly nine months after its GA; v3.6 until v3.9 reaches GA, planned for August 2027.
- Best-effort fixes for EOL lines happen, but not reliably. Plan to stay on a supported line.
- Patches promise no breaking changes; minors may carry changes with workarounds; majors carry incompatible changes. Read the upgrade note for every minor version you cross.
- Bundled Helm and Kustomize move only by patch versions inside a line, so tool minor upgrades arrive with Argo CD minor upgrades.
- Alpha features may be removed; Beta features may change. At v3.6.3 every Beta feature and every Alpha feature except the ApplicationSet Web UI is off until you enable it, so keep an inventory of what you enabled.
- The v3.4 line starts at v3.4.1. Do not assume every line has a `.0` release.

## Common misconceptions

- **"A minor release is safe to apply blind."** Minors can carry changes that need action, such as the cluster-version label change in v3.4.
- **"Old versions keep getting security fixes."** Only the three newest minor versions are guaranteed fixes.
- **"Beta means almost stable, so it is fine everywhere."** Beta features may change incompatibly between releases.
- **"If the CRD accepts the field, the feature is supported."** Unstable fields are in the CRDs regardless of maturity or whether the feature is on.
- **"The CLI refuses to talk to a mismatched server."** It only refuses clients older than 1.4.0.
- **"Upgrading Argo CD does not change my manifests."** A new bundled Helm or Kustomize can change what renders.

## Self-check questions

1. On 2027-03-01, assuming the schedule held, which Argo CD minor lines are supported?
2. Why did no v3.3 patch appear after 2026-11-03?
3. GHSA-786q-9hcg-v9ff lists v2.13.9 as patched. Was v2.13 supported at the time? What does that tell you about the policy?
4. Your platform uses `controller.sharding.algorithm: consistent-hashing`. What maturity status does it have, what is the code default, and what must your upgrade checklist include?
5. Why might the same chart render differently after upgrading from v3.5 to v3.6, but not after upgrading from v3.6.2 to v3.6.3?
6. A script installs "the latest patch" of a line by downloading `v<line>.0` and incrementing. Where does it break?
7. Name two Beta features at v3.6.3 and the setting that enables each.

> [!success]- Answers
> 1. v3.7 reaches GA on Feb. 2, 2027 (planned), so the three newest minors are v3.7, v3.6 and v3.5. v3.4 became EOL on v3.7's GA.
> 2. v3.6.0 reached GA on 2026-11-03, making v3.6, v3.5 and v3.4 the three supported lines. v3.3 became EOL; its last patch, v3.3.19, came the day before.
> 3. No. On 2025-09-04 the supported lines were v3.1, v3.0 and v2.14. The v2.13 fix was a best-effort backport of a critical fix, which `SECURITY.md` allows but does not guarantee. Later advisories (the webhook DoS fixes) were not backported that far.
> 4. Alpha (introduced v2.12.0); the code default is `legacy` (`DefaultShardingAlgorithm` in `common/common.go`). The checklist must include re-reading `feature-maturity.md` at the target version, the upgrade note, and a tested way to fall back to `legacy`.
> 5. Bundled tools change only by patch version within a line (security policy), but a new minor line can bring a new Helm or Kustomize minor version. Compare `hack/tool-versions.sh` between the tags.
> 6. At v3.4: the tag `v3.4.0` exists but has no GitHub release or release assets; the first 3.4 release is v3.4.1.
> 7. Any two of: AppSet Progressive Syncs (`applicationsetcontroller.enable.progressive.syncs`), Proxy Extensions (`server.enable.proxy.extension` plus `extension.config`), Service Account Impersonation (`application.sync.impersonation.enabled` in `argocd-cm`), Source Hydrator (`hydrator.enabled`).

## Exercises

1. Fetch the GitHub releases list for `argoproj/argo-cd` and compute, for every v2 and v3 minor line, the number of days between its GA and its last patch. Compare the result with the "three minor versions" rule.
2. Diff `docs/operator-manual/feature-maturity.md` between v3.5.9 and v3.6.3 in a clone. Did any feature change status? Then do the same for `hack/tool-versions.sh`.
3. Write the feature inventory for your own (or an imagined) Argo CD instance: every non-stable flag and field in use, its status, owner and fallback.
4. Design an upgrade calendar for an organisation that freezes changes in December and August. Show that it never runs an EOL line, given the planned GA dates.
5. Read the GitHub security advisories for `argoproj/argo-cd` published in the last twelve months. For each, check whether your version was affected and whether its patched versions include your line.

## What changed in your mental model?

Before: an Argo CD version is something you install and upgrade when there is time. After: every line has a predictable, roughly nine-month support window driven by a quarterly cadence, every minor upgrade is a reading task as well as a deployment, and every non-stable feature you turn on is a commitment to re-check on each upgrade. Support, compatibility and maturity are all written down in versioned documents, and the release history shows how closely the project follows them.

## Can you explain this to a teammate?

Your manager asks whether the platform can "skip upgrades this year". In two minutes, explain the three-minor support rule, what it means for v3.6 in calendar terms, what best-effort backports are and why you cannot rely on them, and why skipping makes the eventual upgrade larger.

## Red-team this design

> Ravi's platform policy: "We upgrade Argo CD once a year, in January, to the newest release available, including release candidates if they are newer. All Alpha and Beta features are enabled everywhere so teams can use them. Bundled tool versions are not tracked. We rely on our image scanner to tell us when an upgrade is needed."

What can go wrong?

> [!success]- Discussion
> - **Yearly upgrades mean months on an EOL line.** Each line is supported for about nine months; upgrading once a year guarantees a stretch without guaranteed security fixes, and each upgrade crosses up to four minor versions of upgrade notes.
> - **Release candidates in production.** RCs exist for testing during the feature freeze; installing one because it is "newer" puts unreleased code on the platform. And a January upgrade lands just after the December RC1 date of the next line.
> - **Everything Alpha and Beta on.** Alpha features may be removed, and their removal "may modify your resources to an unpredictable state"; Beta features may change incompatibly. Enabling all of them everywhere maximises the blast radius and makes the yearly upgrade riskier.
> - **Untracked tool versions.** A minor upgrade can bring a new Helm or Kustomize minor version that changes rendered manifests; without tracking, nobody looks.
> - **Scanner-driven upgrades.** The security policy explains that scanners produce many false positives; meanwhile real advisories are published as GitHub security advisories, which the policy does not watch.
> - **Better:** quarterly minor upgrades after the first patch, patch upgrades within weeks, an inventory of enabled non-stable features with owners, tool-version diffs per upgrade, and a subscription to the project's security advisories.

## Common interview and system-design question

*"How would you define an upgrade and support policy for Argo CD in a regulated organisation?"* A strong answer cites the project's actual policy: quarterly minor releases with a seven-week RC freeze, patches as needed, fixes only for the three newest minor versions, and best-effort backports that cannot be relied on. It turns that into a cadence (one minor per quarter, staged, after the first patch), a reading list per upgrade (upgrade notes, release notes, maturity page, tool versions), an inventory of Alpha and Beta features with owners and fallbacks, tested Kubernetes ranges across the fleet, and artifact verification with cosign and SLSA provenance. Strong candidates mention that the plan dates are plans, that v3.4 started at v3.4.1, and that bundled Helm and Kustomize changes ride along with minor upgrades.

## What to build next

Put the policy into practice with [[02 - Upgrades and Breaking Changes]], connect it to supply-chain controls in [[02 - Supply Chain and Source Integrity]], and continue with the extension points of Argo CD, starting with notifications.

**Next:** [[02 Argo CD/08 Extending Argo CD/_landing]]
