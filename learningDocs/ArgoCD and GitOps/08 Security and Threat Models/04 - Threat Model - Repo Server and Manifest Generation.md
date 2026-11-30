#argocd #security #threat-model #manifests #supply-chain

# Threat model: the repo server and manifest generation

> [!abstract] What you will learn
> - Why the repo server is the most exposed component inside Argo CD: it runs Helm, Kustomize, Jsonnet, Git and plugins on content that tenants control, for every tenant, in one process.
> - What is worth protecting there: repository credentials in flight, the secrets in the repo server's own environment, other tenants' checkouts, the integrity of the manifests the controller applies, and the repo server's network position.
> - Where its trust boundaries are: the unauthenticated gRPC port, the line between repository content and tool execution, the plugin sidecars, render-time fetches from the outside world, the manifest cache in Redis, and the local-diff upload path that needs only read access.
> - Ten attack vectors, each anchored in published advisories: command execution through tool features, file reads outside the checkout, environment disclosure, the pivot from the repo server to Redis and the controller, plugin input injection, render-time fetches that bypass the project's allow list, and denial of service.
> - The controls for each vector, where they are enforced, and the log lines and metrics that show an attack, verified against the source at v3.6.3.
> - The residual risk that remains as long as one shared process renders everyone's content.

This model opens up the repo-server boundary from [[03 - Threat Model - Argo CD Control Plane]], where it appeared as vectors T8 and T13. The method, IDs and ratings follow [[00 - How These Argo Threat Models Work]]. How the repo server works is in [[04 - The Repo Server]], and each tool has its own chapter in [[02 Argo CD/02 Sources and Manifest Generation/_landing]]; this chapter links them instead of re-explaining. Signed commits, image provenance, pinning and the question of who can put content in front of the repo server are in [[02 - Supply Chain and Source Integrity]]; this model starts where that chapter's "repo-server isolation as the last line" ends, and the repo-server items of the hardening checklist are in [[01 - Argo CD Security Model and Hardening]].

## The system under review

The repo server answers one question for its callers: "given this source at this revision, what are the manifests?" ([[04 - The Repo Server]]). The application controller, the API server, the ApplicationSet controller and the notifications controller call it over gRPC on port 8081, and every request carries the `Repository` object with its credentials. The repo server resolves the revision, clones or pulls the source into a randomised directory under `/tmp`, runs the right tool, injects tracking metadata, caches the result in Redis for 24 hours, and returns JSON manifests. The controller then applies them with its own credentials.

Asha's team and Mallory's team share the instance. Each team can push to its own repositories on `git.example.com`, and each has `applications, create`, `update` and `get` in its own AppProject. Ravi has added one Config Management Plugin (CMP) sidecar for a team that renders with a custom tool.

**In scope:** the repo server's gRPC surface, everything that happens between "content arrives" and "manifests leave", the CMP sidecars, render-time fetches by the tools, the repo server's own secrets and network position, the manifest cache it writes, and the API server's local-diff upload path into it. **Out of scope, with the model that covers it:** who may push to the repositories and whether commits are signed ([[02 - Supply Chain and Source Integrity]]); what the controller does with correct manifests that a project forbids ([[05 - Threat Model - Multi-Tenant Argo CD]]); Git file and directory generators of ApplicationSets ([[06 - Threat Model - ApplicationSets with SCM Generators]]); Redis itself and the rest of the control plane ([[03 - Threat Model - Argo CD Control Plane]]).

**Assumptions.** The default install of [[00 - How These Argo Threat Models Work]] (Argo CD v3.6.3 from `install.yaml`, SSO configured), with these repo-server defaults: Helm, Kustomize and Jsonnet enabled (`helm.enable`, `kustomize.enable`, `jsonnet.enable` unset), no `kustomize.buildOptions`, `helm.valuesFileSchemes` at its default `http, https`, out-of-bounds symlink checks on, no repo-server mTLS, the shipped ingress-only NetworkPolicy, the stock container hardening (non-root, read-only root filesystem, no ServiceAccount token). Vectors about plugins assume one CMP sidecar added the documented way.

The data flow diagram. Flows F1 to F8.

```mermaid
flowchart LR
    subgraph CALLERS["Zone: Argo CD callers"]
        CTL["application-controller"]
        API["argocd-server"]
        OTH["ApplicationSet and notifications controllers"]
    end
    subgraph USERS["Zone: users"]
        U(["Asha, Mallory: CLI local diff"])
    end
    subgraph RSPOD["Zone: argocd-repo-server pod"]
        RS["repo-server process: clones, locks, caches"]
        TOOLS["helm, kustomize, jsonnet, git"]
        CMP["CMP sidecar"]
        DISK[("/tmp: every tenant's checkouts")]
    end
    subgraph SRC["Zone: sources and the internet"]
        GIT[("Git, Helm and OCI repositories")]
        REM[("Remote bases, chart dependencies, remote value files")]
    end
    R[("argocd-redis")]
    U -->|"F7 upload files for local diff"| API
    CTL -->|"F1 GenerateManifest with Repository credentials"| RS
    API -->|"F1 manifests for the UI, F7 GenerateManifestWithFiles"| RS
    OTH -->|"F1 Git files, commit metadata"| RS
    RS -->|"F2 fetch, pull, extract"| GIT
    GIT -->|"F2 content"| DISK
    RS -->|"F3 run tool on checkout"| TOOLS
    TOOLS -->|"F5 render-time fetches"| REM
    RS -->|"F4 tar stream, env, optional Git credentials"| CMP
    RS -->|"F6 write and read mfst entries"| R
    RS -->|"F8 manifests"| CTL
```

The key fact: everything inside the repo-server pod runs as one user, for every tenant, with the credentials of whichever request is in flight. The randomised directories, permission flipping and symlink checks described in [[04 - The Repo Server]] slow down a read primitive; they do not create a boundary between tenants that survives code execution.

## Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Repository credentials in flight | Each request carries the source's credentials; Git receives them through the askpass socket, Helm through `helm repo add` or registry login, plugins with `provideGitCreds` ([[08 - Private Repositories and Credential Templates]]) |
| A2 | Secrets in the repo server's own environment and files | `REDIS_PASSWORD` from the `argocd-redis` Secret is in its environment in the default manifests; the gRPC TLS key; any secret a CMP sidecar holds, such as decryption keys, which `docs/operator-manual/security.md` names explicitly |
| A3 | Other tenants' checkouts, charts and extracted artifacts on `/tmp` | Source code and anything committed to it, for every repository the instance renders |
| A4 | Integrity of the rendered manifests | The controller applies them with cluster credentials; whoever controls them controls the destination |
| A5 | The manifest cache in Redis | A 24-hour store of A4 that the repo server trusts on read ([[07 - Redis and the Caching Layers]]) |
| A6 | Repo-server availability | Every refresh and sync of every Application needs it |
| A7 | The repo server's network position | No egress NetworkPolicy ships, so it can reach whatever the cluster network can: internal services, cloud metadata endpoints, the internet |

## Actors

| ID | Actor | Position and capability |
|---|---|---|
| - | Application controller and API server | Legitimate callers; send credentials chosen from Argo CD's Secrets |
| - | Asha, application developer | Pushes to her team's repository; creates and updates her team's Applications |
| M1 | Mallory as a repository writer | Can push to a repository some project allows: charts, kustomizations, Jsonnet, YAML, `.argocd-source.yaml`, symlinks |
| M2 | Mallory as an Application author | Can set any field of an Application in her project: Helm parameters, `releaseName`, `valueFiles`, Kustomize options, plugin `env` and `parameters` |
| M3 | Mallory as a reader | Has only `applications, get` on some Application; can call the local-diff upload |
| M4 | Mallory with a pod in the cluster | Can open TCP connections to port 8081 if the network allows it |
| M5 | A hostile or compromised upstream | A Helm repository, OCI registry, remote Kustomize base or value-file host that the tools fetch from |
| M6 | A compromised plugin image | Code that runs in the CMP sidecar with whatever the sidecar can reach |

## Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Callers to the gRPC port 8081 | F1, F7 | That the caller is an Argo CD component, or that the credentials and repository it names are ones it is allowed to use |
| B2 | Repository content to tool execution | F2, F3 | That paths, symlinks, refs, templates and options in the content are benign |
| B3 | Repo server to CMP sidecar | F4 | That files, `ARGOCD_ENV_*` and `PARAM_*` values are safe to interpolate, or that the sidecar is trustworthy with credentials |
| B4 | Tools to the outside world at render time | F5 | That a fetched base, chart or value file is covered by the project's `sourceRepos`, or will be the same tomorrow |
| B5 | Repo server to Redis | F6 | That a cache entry was written by an honest repo server |
| B6 | One tenant's render to another's | All flows, logically | That one Application's content cannot read or affect another's |
| B7 | Users to the repo server through the API server's upload path | F7 | That someone allowed to read an Application is trusted to run tools on arbitrary content |

B6 has no line on the diagram. It is the reason this model exists: a single process, one disk and one cache serve every tenant.

## Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B1; S, I, E | **Calling the repo server directly.** The gRPC server has no authentication interceptor ([[01 - Argo CD Architecture Overview]]). Without mTLS, any process that reaches port 8081 (M4) can ask it to render any repository with credentials it supplies, run plugins on it, and receive the output. The shipped NetworkPolicy, which admits four Argo CD pod labels, is the only control, and it holds only if the network plugin enforces it | A1, A3, A6 |
| T2 | B2; E | **Command execution through tool features.** Three critical and high advisories in 2026 ran commands inside the repo server from content or configuration: a Kustomize remote `ref` beginning with `--upload-pack` (GHSA-9v9p-x54c-58gc, CVE-2026-113708), a kustomization's `helmGlobals.configHome` loading a Helm downloader plugin when `--enable-helm` is set (GHSA-fw5c-w8rc-j7fx, CVE-2026-113709), and shell metacharacters in an SSH repository's proxy URL (GHSA-j6cw-g6p4-7hch, CVE-2026-55797). All are fixed at v3.6.3. The class remains: the upstream security page warns that an attacker with write access may "construct malicious helm charts or kustomizations", and every tool feature that fetches or executes is a candidate | A1 to A7 |
| T3 | B2, B6; I | **Reading files outside the checkout.** A long series of advisories let content name files elsewhere on the repo server: Helm value-file traversal and symlinks (GHSA-63qx-x74g-jcr7, CVE-2022-24348; GHSA-r9cr-hvjj-496v, CVE-2022-24730; GHSA-h6h5-6fmq-rh28, CVE-2022-24731), symlinked manifests and YAML (GHSA-6gcg-hp2x-q54h, CVE-2022-24904; GHSA-q4w5-4gq2-98vm, CVE-2022-31036), predictable Helm chart paths (GHSA-6jqw-jwf5-rp8h, CVE-2023-40026), symlinked override files (GHSA-v9xr-fwqf-mgq4), and Jsonnet imports by absolute path (GHSA-m3vr-7329-44ww, CVE-2026-113672). The targets are other tenants' checkouts and the process's own files. At v3.6.3 two settings re-open parts of this deliberately: `--allow-oob-symlinks` and `kustomize.buildOptions` with `--load-restrictor LoadRestrictionsNone` ([[03 - Kustomize in Argo CD]]) | A3, A2 |
| T4 | B2; I | **Disclosing the repo server's environment.** The Helm release name was evaluated as a template, so whoever could set `spec.source.helm.releaseName` (M2) could render environment variables, which include `REDIS_PASSWORD` in default installations, into manifests or error messages (GHSA-v2hj-322q-6cg4, fixed in v3.6.3, v3.5.9 and v3.4.15). Helm OCI credentials were once written to the logs (GHSA-6w87-g839-9wv7). Errors from tools travel back into `ComparisonError` conditions that every reader of the Application sees | A2, A1 |
| T5 | B5; T, E | **From the repo server to the cluster.** Code execution or environment disclosure in the repo server yields `REDIS_PASSWORD`, and the shipped Redis NetworkPolicy admits the repo server by design. A manifest entry written to Redis with a recomputed hash is served to the controller, which applies it (GHSA-9766-5277-j5hr, CVE-2024-31989). A repo server under Mallory's control can also simply answer `GenerateManifest` with any manifests. Either way the controller's credentials do the rest | A4, A5, then the cluster |
| T6 | B3; E, I | **Plugin input and plugin trust.** `ARGOCD_ENV_*`, `PARAM_*` and repository files come from Application authors and repository writers; a `generate` script that interpolates them into `sh -c` runs their commands in the sidecar ([[07 - Config Management Plugins]]). With `provideGitCreds: true` the sidecar receives the source repository's credentials. A crafted tarball could write outside the extraction directory and replace the plugin's executable (GHSA-rq7v-q562-vwcq, fixed in v3.6.0, v3.5.5, v3.4.11 and v3.3.16). A sidecar that shares the repo server's `/tmp` can read every tenant's checkout. A `generate` that pipes and loses a failure returns empty output, which automated prune treats as "delete everything" | A1, A2, A3, A4 |
| T7 | B4; T, I | **Render-time fetches outside the project's allow list.** `docs/operator-manual/security.md`: "Argo CD's repository allow-list only restricts the initial repository which is cloned." Kustomize remote bases, Helm charts inflated by Kustomize with `--enable-helm`, and remote Helm value files are fetched by the tools themselves. Remote value files make the repo server issue HTTP requests to any address an Application author chooses ([[04 - Helm in Argo CD]]). With no egress policy, those requests reach internal services | A4, A7 |
| T8 | B7, B2; E, I | **Rendering uploaded content with only read access.** `GetManifestsWithFiles` (`POST /api/v1/applications/manifestsWithFiles`, used by `argocd app diff --local --server-side-generate`) checks only `applications, get` before streaming the caller's files to the repo server with the Application's repository and project settings (`server/application/application.go`). GHSA-fw5c-w8rc-j7fx and GHSA-m3vr-7329-44ww both list this path: a reader (M3) could exploit them without push access. Tar handling on this path has also been a denial-of-service vector (GHSA-g687-f2gx-6wm8, CVE-2023-40584) | A1 to A6 |
| T9 | B2, B4; D | **Exhausting the shared renderer.** Large directory manifests (GHSA-jhqp-vf4w-rpwq, CVE-2022-31016), an unbounded Helm index from a hostile registry (GHSA-jhwx-mhww-rgc3, CVE-2024-29893), an oversized OCI manifest (GHSA-w996-f2wq-x9c6), one broken Helm repository entry stopping dependency builds for all projects (GHSA-94mc-2ch7-r5r5). Without advisories: renders that run to the 90-second exec timeout, Kustomize Applications with overrides holding a monorepo's clone exclusively, and three failures pausing generation for 60 minutes ([[04 - The Repo Server]]). One tenant's content slows or stops every tenant's reconciliation | A6 |
| T10 | B2, B4; T, R | **Changing what renders without changing anything reviewed.** `.argocd-source.yaml` overrides change Helm values or Kustomize images from inside the repository, invisible in the Application spec ([[01 - Application Sources and Tool Detection]]); remote bases pinned to a branch and charts re-published under the same version change the output of an unchanged commit, and the 24-hour cache hides the change until it expires; repository settings pointed at a proxy or marked `insecure` let a machine in the middle serve its own revision (GHSA-mfgm-4p7x-3ccr). Repo-server logs name the Application and cache key, not the person behind the change | A4 |

## Impact

Ratings follow [[00 - How These Argo Threat Models Work]], for a first deployment with the assumptions above. "Repository writer" means anyone who can push to a repository some project allows, which in most organisations is far more people than Argo CD administrators.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Renders with chosen credentials, plugin execution, other tenants' content | Medium: needs a pod and a network plugin that does not enforce policy | High |
| T2 | Commands as the repo-server user: credentials in flight, every checkout, the Redis password, then T5 | Low at v3.6.3 for the published bugs; the class stays Medium as new tool features appear | Critical |
| T3 | Other tenants' source and secrets committed to it; process files | Low at v3.6.3 with defaults; High with `--allow-oob-symlinks` or `LoadRestrictionsNone` on a shared instance | High |
| T4 | Redis password and other environment values disclosed | Low at v3.6.3; High on unpatched versions for any Application author | High, because it leads to T5 |
| T5 | Arbitrary manifests applied by the controller | Follows from T2 or T4 | Critical |
| T6 | Commands in the sidecar, its secrets and, with `provideGitCreds`, repository credentials | Medium: depends on how the plugin's scripts were written | High to Critical |
| T7 | Content outside the allow list deployed; internal services probed from the repo server | High: remote value files are allowed by default | Medium to High |
| T8 | A reader triggers renders of her own content with the Application's settings | Medium: any `get` grant suffices | Critical when combined with a tool bug, Medium otherwise |
| T9 | Reconciliation slows or stops for every tenant | Medium | Medium |
| T10 | Unreviewed changes deployed; no record of who made them | High: override files and floating references are common | Medium to High |

## Controls

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1 | **Only Argo CD reaches port 8081, and it proves who it is.** Keep `argocd-repo-server-network-policy` on a network plugin that enforces it; enable repo-server mTLS by providing the `argocd-repo-server-mtls` client CA and the clients' certificates, and strict TLS on the callers (`*.repo.server.strict.tls`) ([[04 - The Repo Server]], `docs/operator-manual/mtls.md`) | Network and repo-server TLS (B1) | From a pod outside `argocd`, a connection to `argocd-repo-server:8081` fails; with mTLS, a client without a certificate is refused |
| C2 | T2, T3, T4, T6, T8, T9 | **Run a patched release.** Every advisory in this model is fixed at v3.6.3; GHSA-v2hj-322q-6cg4 only in the v3.6.3, v3.5.9 and v3.4.15 patch releases ([[09 - Release Cadence, Support and Feature Maturity]]) | Operations | The repo-server image tag is a current supported patch release |
| C3 | T2, T3, T7 | **Turn off what you do not use.** Set `helm.enable`, `kustomize.enable` or `jsonnet.enable` to `"false"` for unused tools (after checking no Application uses them); do not set `--enable-helm` instance-wide, and give it to the teams that need it through a named CMP; never set `--allow-oob-symlinks` or `--load-restrictor LoadRestrictionsNone` on an instance tenants share ([[01 - Application Sources and Tool Detection]], [[03 - Kustomize in Argo CD]]) | `argocd-cm`, repo-server flags (B2) | `argocd-cm` and `argocd-cmd-params-cm` contain none of those settings; `kubectl get applications -A -o jsonpath` shows no Application of a disabled type |
| C4 | T7 | **Constrain render-time fetches.** Restrict `helm.valuesFileSchemes` (for example to `https` or to nothing tenants need); pin remote bases and chart dependencies to tags or digests; add an egress NetworkPolicy for the repo server that allows only your Git, Helm and OCI hosts and Redis | `argocd-cm` and network (B4) | A test Application with `valueFiles: [http://169.254.169.254/]` fails to render; an egress test from the repo-server pod to an internal service fails |
| C5 | T4, T5 | **Make the repo server's secrets worth less.** Keep it free of extra secrets (no decryption keys in the repo-server container; in a sidecar only if that sidecar's repositories are trusted, per the security page); give Argo CD read-only repository credentials scoped to the repositories it needs; keep Redis per instance with its password, so a leaked password reaches one instance ([[07 - Redis and the Caching Layers]]) | Repo-server Deployment, repository credentials (B2, B5) | `kubectl -n argocd get deploy argocd-repo-server -o yaml` lists only the shipped environment; the Git user Argo CD uses has no write access |
| C6 | T6 | **Write plugins like code that handles hostile input.** Quote every `ARGOCD_ENV_*` and `PARAM_*` value and pass them as separate arguments; `set -o pipefail`; give the sidecar its own `/tmp`; leave `provideGitCreds` off unless the plugin is audited; pin the plugin image by digest; prefer explicit plugin names over discovery for tenant Applications ([[07 - Config Management Plugins]]) | Plugin configuration and sidecar spec (B3) | A test Application with `ARGOCD_ENV_X` set to `x; id` renders the literal string or fails, and runs no command |
| C7 | T8 | **Treat `applications, get` as "may run the renderer".** Grant `get` only to people who may also submit content for rendering; where local diff is not needed, block `POST /api/v1/applications/manifestsWithFiles` at the ingress (the advisories note this closes only the upload path) | API server RBAC and ingress (B7) | A request to that path from outside the admin network gets 403 at the ingress |
| C8 | T9 | **Bound each render.** Keep `--max-combined-directory-manifests-size` (default `10M`) and the Helm, OCI and streamed-tar size limits enabled; set `reposerver.parallelism.limit`; run enough replicas and memory; move Kustomize overrides into Git overlays so renders share the clone ([[05 - Manifest Generation at Scale]]) | Repo-server flags and Deployment (B2) | A mass refresh keeps `argocd_repo_pending_request_total` bounded and no repo-server pod is OOM-killed |
| C9 | T10 | **Review what actually renders.** Treat `.argocd-source*.yaml` files as configuration under review (CODEOWNERS on them); pin remote references; avoid `insecure` repositories and unexplained proxies; diff rendered manifests in CI (`argocd app diff`, or render in CI) rather than only the source ([[02 - Supply Chain and Source Integrity]]) | Repository process (B2, B4) | A pull request that adds `.argocd-source.yaml` requires a platform reviewer |
| C10 | T1 to T9 | **Contain the pod.** Keep the stock hardening (non-root, read-only root filesystem, dropped capabilities, `RuntimeDefault` seccomp, `automountServiceAccountToken: false`); for an instance with untrusted tenants, consider separate Argo CD instances per trust level so a repo-server compromise reaches one tenant group ([[03 - Hub-and-Spoke vs Instance per Cluster]], [[05 - Threat Model - Multi-Tenant Argo CD]]) | Pod spec, topology (B6) | `kubectl -n argocd get deploy argocd-repo-server -o yaml` shows the stock `securityContext` |

> [!danger] Production-critical
> The repo server is where tenant content becomes code execution if any tool, plugin or option lets it, and its default environment holds the Redis password that leads to the controller. Three settings decide how much a single bug costs: whether only Argo CD can reach port 8081 (C1), whether the repo server can reach anything beyond your sources and Redis (C4), and whether tenants of different trust share one instance (C10). None of them is set safely by default except the ingress policy, and that one depends on your network plugin.

## Detection signals

| ID | Vectors | Signal | Where it comes from | Starting threshold |
|---|---|---|---|---|
| D1 | T1 | Connections to port 8081 from pods without an Argo CD component label | Network flow logs | Any occurrence |
| D2 | T2 | `git wrapper: unrecognized 'git fetch' invocation, refusing (see GHSA-9v9p-x54c-58gc)`; unexpected child processes or outbound connections from the repo-server pod | Render errors in Application conditions and repo-server logs (the wrapper is `util/kustomize/gitwrapper.go`); runtime security tooling | Any occurrence |
| D3 | T3 | `repository contains out-of-bounds symlink`, `chart contains out-of-bounds symlink`, `oci image contains out-of-bounds symlink`, `streamed files contains out-of-bounds symlink`, all with `security: 3`; `jsonnet import "<path>" resolves outside repository root` | Repo-server logs (`reposerver/repository/repository.go`) | Any occurrence; review the commit that caused it |
| D4 | T4 | Generated manifests or `ComparisonError` messages containing strings shaped like secrets; Application fields such as `releaseName` containing `{{` | Scans of rendered manifests (`argocd app manifests`) and Application specs | Any match |
| D5 | T5 | `Manifest hash did not match expected value or cached manifests response is empty, treating as a cache miss`; resources applied that the rendered source does not contain; Redis connections from anything but the three clients | Repo-server logs; diff of `argocd app manifests --source git` against a fresh render; network flow logs | Any hash mismatch; any applied resource missing from a fresh render |
| D6 | T6 | `Plugin command returned zero output` at warn level; sidecar processes other than the plugin's commands | CMP sidecar logs (`cmpserver/plugin/plugin.go`); runtime tooling | Any zero-output render of an Application that previously had resources |
| D7 | T7 | Egress from the repo-server pod to hosts outside the source allow list, especially private ranges and metadata addresses; Applications with `http://` value files | Network flow logs; Application spec scan | Any connection outside the source allow list |
| D8 | T8 | `grpc_server_handled_total{grpc_service="application.ApplicationService",grpc_method="GetManifestsWithFiles"}` rising, by caller where your proxy logs it | API server metrics on 8083; ingress logs | Calls above the team's normal local-diff use |
| D9 | T9 | `argocd_repo_pending_request_total` high for one repository, `argocd_repo_parallelism_wait_duration_seconds` rising, repo-server OOM kills and restarts, `Manifest generation error (cached)` on many Applications | Repo-server metrics on 8084 ([[03 - Argo CD Metrics and Alerting]]); pod status; Application conditions | Pending requests above `reposerver.parallelism.limit` for more than a few minutes; any OOM kill |
| D10 | T10 | Commits that add or change `.argocd-source*.yaml`; repositories with `insecure` or a `proxy` set; rendered output changing for an unchanged revision after a hard refresh | Git history; repository Secret scan; rendered-manifest history | Any change to an override file without platform review |

## Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | One process renders every tenant's content (T2, T3, T6) | The repo server is shared by design; directory permissions and symlink checks are defence in depth, not isolation after code execution | The platform owner, by choosing one instance or several |
| R2 | New tool features will produce new execution and file-read bugs (T2, T3) | Helm, Kustomize, Jsonnet and Git evolve independently of Argo CD; the 2026 advisories each came from an upstream feature | The platform owner, by patching and disabling unused tools |
| R3 | The repo server holds the Redis password (T5) | All three Redis clients share the `argocd-redis` Secret in the shipped manifests, and cache entries are not signed at v3.6.3 | The platform owner |
| R4 | Render-time fetches are governed by the tools, not by `sourceRepos` (T7) | Documented limitation of the allow list | Each project owner, with C4 |
| R5 | Readers of an Application can run the renderer on their own content (T8) | Local diff is a supported feature that needs only `get` | The platform owner, with C7 |
| R6 | Plugins are as safe as their scripts (T6) | Argo CD prefixes and passes values safely; what the script does with them is the plugin author's | The plugin owner |

## Sources

- `argo-cd` `reposerver/server.go`, `NewServer`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `checkOutOfBoundsSymlinks` call sites, `confinedImporter` validation (`jsonnet import ... resolves outside repository root`), `runConfigManagementPluginSidecars`, at v3.6.3
- `argo-cd` `server/application/application.go`, `GetManifestsWithFiles`, at v3.6.3
- `argo-cd` `server/server.go`, `sensitiveMethods` (`GetManifestsWithFiles` excluded from payload logs), at v3.6.3
- `argo-cd` `cmpserver/plugin/plugin.go` (`Plugin command returned zero output`), at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go` (`--allow-oob-symlinks`, size-limit flags), at v3.6.3
- `argo-cd` `manifests/base/repo-server/argocd-repo-server-deployment.yaml` (`REDIS_PASSWORD`, `securityContext`, `automountServiceAccountToken: false`) and `argocd-repo-server-network-policy.yaml` (ingress only), at v3.6.3
- `argo-cd` `docs/operator-manual/security.md` ("Git & Helm Repositories", "Tool command invocation", "Remote bases and helm chart dependencies") at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cm.yaml` (`helm.valuesFileSchemes`) and `docs/operator-manual/mtls.md` at v3.6.3
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30): GHSA-9v9p-x54c-58gc (CVE-2026-113708), GHSA-fw5c-w8rc-j7fx (CVE-2026-113709), GHSA-j6cw-g6p4-7hch (CVE-2026-55797), GHSA-63qx-x74g-jcr7 (CVE-2022-24348), GHSA-r9cr-hvjj-496v (CVE-2022-24730), GHSA-h6h5-6fmq-rh28 (CVE-2022-24731), GHSA-6gcg-hp2x-q54h (CVE-2022-24904), GHSA-q4w5-4gq2-98vm (CVE-2022-31036), GHSA-6jqw-jwf5-rp8h (CVE-2023-40026), GHSA-v9xr-fwqf-mgq4, GHSA-m3vr-7329-44ww (CVE-2026-113672), GHSA-v2hj-322q-6cg4, GHSA-6w87-g839-9wv7, GHSA-9766-5277-j5hr (CVE-2024-31989), GHSA-rq7v-q562-vwcq, GHSA-g687-f2gx-6wm8 (CVE-2023-40584), GHSA-jhqp-vf4w-rpwq (CVE-2022-31016), GHSA-jhwx-mhww-rgc3 (CVE-2024-29893), GHSA-w996-f2wq-x9c6, GHSA-94mc-2ch7-r5r5, GHSA-mfgm-4p7x-3ccr

## Key takeaways

- The repo server executes tenant-controlled content with real tools, for every tenant, in one process. Its isolation features slow a read primitive; they do not survive code execution.
- Its gRPC port has no authentication. The NetworkPolicy, enforced by your network plugin, and optional mTLS are the only controls.
- The 2026 advisories each turned an upstream tool feature into command execution or file reads. Disable unused tools and never enable `--allow-oob-symlinks`, `LoadRestrictionsNone` or instance-wide `--enable-helm` on a shared instance.
- The repo server holds the Redis password, and Redis holds manifests the controller applies. A repo-server compromise is a cluster compromise.
- The project's `sourceRepos` governs the first clone only. Remote bases, charts inflated by Kustomize and remote value files are fetched by the tools, and the repo server has no egress policy by default.
- `applications, get` is enough to run the renderer on uploaded content through local diff.

## Common misconceptions

- **"The repo server has no Kubernetes token, so compromising it is harmless."** It holds repository credentials in flight, every tenant's checkouts, and the Redis password that leads to the controller.
- **"`sourceRepos` controls everything a render can fetch."** The docs say it restricts only the initial repository.
- **"Read-only users cannot affect rendering."** Local diff streams their files to the repo server after checking only `get`; two critical advisories used exactly that path.
- **"Out-of-bounds symlink checks make the repo server safe for untrusted content."** They block one technique. Absolute paths in kustomizations with `LoadRestrictionsNone`, tool bugs and plugins are others.
- **"Plugin values are prefixed, so plugins are safe."** The prefix stops Application authors from setting `PATH` or `LD_PRELOAD`; it does nothing if the script interpolates the value into a shell command.

## Self-check questions

1. Why does the model treat code execution in the repo server as equivalent to code execution on a destination cluster? Name the two steps.
2. What did GHSA-fw5c-w8rc-j7fx and GHSA-m3vr-7329-44ww have in common regarding who could exploit them, besides repository writers?
3. Which three settings at v3.6.3 deliberately re-open file reads or tool features that the defaults keep closed?
4. Why does restricting `helm.valuesFileSchemes` and adding an egress policy belong in a repo-server threat model rather than only in a network one?
5. A plugin's `generate` is `sh -c "mytool render --name $ARGOCD_ENV_NAME | yq ..."`. Name two separate problems.
6. Which log line tells you a symlink attack on the checkout was blocked, and at which security level is it logged?

> [!success]- Answers
> 1. The repo server's environment contains `REDIS_PASSWORD`, and the Redis NetworkPolicy admits the repo server. With both, an attacker writes a manifest cache entry with a recomputed (unkeyed) hash, and the controller applies it with its cluster credentials. Alternatively, a repo server under attacker control answers `GenerateManifest` with chosen manifests directly.
> 2. Both could be triggered through `POST /api/v1/applications/manifestsWithFiles`, which needs only `applications, get` on an existing Application, so a reader without push access could exploit them.
> 3. `--allow-oob-symlinks` on the repo server, `kustomize.buildOptions` with `--load-restrictor LoadRestrictionsNone`, and `kustomize.buildOptions` with `--enable-helm` (safe from GHSA-fw5c-w8rc-j7fx at v3.6.3 but still letting every kustomization fetch charts outside `sourceRepos`).
> 4. Because the requests originate from the repo server on behalf of Application authors: anyone who can set `valueFiles` chooses the URL, and the repo server's network position (no shipped egress policy) decides what that URL can reach. The control is a repo-server setting plus a policy on the repo-server pod.
> 5. The unquoted `$ARGOCD_ENV_NAME` inside `sh -c` lets an Application author inject commands (`x; curl ...`). The pipe hides a failure of `mytool`, so an error renders as empty output, and automated prune deletes everything the Application owns. Quote and pass as an argument; `set -o pipefail`.
> 6. `repository contains out-of-bounds symlink` (or the chart, OCI and streamed-files variants), logged with the `security` field at level 3, "likely malicious events but one that had no side effects or was blocked".

## Exercises

1. Read `reposerver/repository/repository.go` at v3.6.3 and list every place where an external command runs. For each, write down which inputs come from the repository, which from the Application spec and which from Argo CD's configuration.
2. Draw the egress NetworkPolicy your repo server needs: your Git hosts, Helm and OCI registries, Redis, and nothing else. Which Applications would break, and why is that information worth having?
3. Take a CMP you run or one from the upstream examples. Review its `init` and `generate` commands against C6 and rewrite them safely.
4. For one shared instance you know, decide whether tenants of different trust levels should get separate instances. Write the argument both ways using R1 and the cost of running more instances.
5. Read GHSA-9v9p-x54c-58gc and the fix in `util/kustomize/gitwrapper.go`. Explain why the fix refuses unknown `git fetch` shapes instead of trying to sanitise them.

## What changed in your mental model?

Before: the repo server is a template renderer behind the controller, unprivileged because it has no Kubernetes token. After: it is a shared code-execution service for tenant content, reachable without authentication on the pod network, holding credentials in flight and the key to the cache the controller trusts. Its safety rests on network policy, patch level, disabled features and, for real isolation, separate instances.

## Can you explain this to a teammate?

A teammate asks for `kustomize.buildOptions: --enable-helm --load-restrictor LoadRestrictionsNone` on the shared instance "because one team needs it". In two minutes, explain what each option does to every other team's Applications, and propose the scoped alternative (a named CMP for that team).

## Red-team this design

> Ravi's shared Argo CD serves twelve teams. To keep things simple, the repo server runs with `--allow-oob-symlinks` (one team symlinks shared values from a sibling repository mounted into the pod), `kustomize.buildOptions: --enable-helm`, and a CMP sidecar that decrypts SOPS files with an age key mounted into the sidecar. The sidecar shares the repo server's `/tmp` "to save disk". Its `generate` is `sh -c "sops -d secrets.yaml | kustomize build . --enable-helm"`. Developers have `applications, get` on every project for visibility. The cluster's network plugin does not enforce NetworkPolicy.

What can go wrong?

> [!success]- Discussion
> - **`--allow-oob-symlinks` on a shared instance (T3):** any repository writer can commit a symlink to another team's checkout or to process files and read them through the rendered output.
> - **A decryption key in a sidecar every team's content reaches (T6, A2):** any execution or file-read bug in that sidecar's tools exposes the key for every team's secrets. The security page warns exactly about plugins holding decryption keys.
> - **Shared `/tmp` (T6, B6):** the sidecar can read every tenant's clone, and anything that runs in it can too.
> - **The pipe (T6):** if `sops -d` fails, `kustomize build` still runs and the failure is lost or the output is wrong; without `pipefail`, a failed render can produce empty output and automated prune deletes the Application's resources.
> - **`get` on every project (T8):** every developer can upload content for any Application's renderer, with that Application's credentials and settings.
> - **No NetworkPolicy enforcement (T1, T5):** any pod can call the repo server directly, and Redis is reachable with the password the repo server holds. Fix the network plugin first; then separate instances by trust level, scope `--enable-helm` and SOPS to named plugins for the teams that need them, give the sidecar its own `/tmp`, and narrow `get`.

## Common interview and system-design question

*"Your platform renders Helm charts and Kustomize overlays that dozens of teams control. How do you keep one team's repository from compromising the platform?"* A strong answer treats rendering as code execution on untrusted input. It isolates the renderer from the control plane (no cluster credentials, network policy so only the controller and API server can call it, mutual TLS, an egress allow list), keeps secrets that rendering does not need out of its environment, disables tool features nobody needs and refuses the options that disable path confinement, writes plugins as hostile-input handlers, bounds resources per render, patches quickly because tool features keep producing new bugs, and separates tenants of different trust into separate renderers when one shared process is not an acceptable blast radius. It also notes the indirect paths: a cache the controller trusts, and a read-only "preview" feature that still runs the renderer.

## What to build next

Write and apply the egress NetworkPolicy from exercise 2 on a test instance, then run a mass hard refresh and list every Application that fails. That list is your inventory of render-time fetches. Then read [[05 - Threat Model - Multi-Tenant Argo CD]], which moves from one shared renderer to one shared control plane.

**Next:** [[05 - Threat Model - Multi-Tenant Argo CD]]
