#argocd #repo-server #manifests #supply-chain

# OCI sources

> [!abstract] What you will learn
> - What an OCI artifact is, in the terms that matter to Argo CD: a manifest, layers with media types, tags and digests.
> - How an `oci://` Application source differs from a Helm chart pulled from an OCI registry through the Helm source type.
> - How the repo server resolves a tag, a digest or a semantic-version constraint to a digest, and which of those steps are cached.
> - The exact rules an artifact must satisfy to be extracted: one content layer, allowed media types, at most ten layers, size limits.
> - How to build a compatible artifact, pin it, and give Argo CD credentials for a private registry.
> - What goes wrong with OCI sources and which metrics and errors show it.

## The problem

Git is a good place for the intent behind a deployment, but not always for the thing you deploy. Teams that render manifests in CI (continuous integration, the pipeline that runs on every commit), vendor large charts, or need an immutable, signed bundle per release want to ship manifests the same way they ship images: as a versioned artifact in a container registry. Registries are already replicated, cached, access-controlled and scanned, and a digest names exactly one set of bytes.

Since v3.1.0 Argo CD can use such an artifact as an Application source (GitHub security advisory, or GHSA, GHSA-w996-f2wq-x9c6 dates the feature to that release). The source looks like any other: a `repoURL`, a `targetRevision`, a `path`. Underneath, the repo server talks to the registry with its own client instead of `git` or `helm`, and the artifact must have a particular shape. This chapter covers that client and that shape. Charts pulled through the Helm source type use Helm's own client and are covered in [[04 - Helm in Argo CD]]; how the result is cached and rendered is the same as for every source and lives in [[04 - The Repo Server]].

## OCI in five terms

The Open Container Initiative (OCI) publishes the specifications that container registries and images follow. Three of them matter here: the image specification (what an artifact looks like), the distribution specification (the HTTP API of a registry), and the media types they define.

| Term | Meaning | Spec |
|---|---|---|
| Manifest | A small JSON document listing a config blob and an ordered list of layers, each as a descriptor (media type, digest, size) | image-spec `manifest.md` |
| Layer | A blob, usually a tar archive. Its media type says how to read it, for example `application/vnd.oci.image.layer.v1.tar+gzip` (a gzip-compressed tar) | image-spec `media-types.md`, `layer.md` |
| Digest | A content hash such as `sha256:...`. The same digest always names the same bytes | image-spec `descriptor.md` |
| Tag | A movable name pointing at a manifest. At most 128 characters matching `[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}`, so `+` is not allowed | distribution-spec `spec.md`, "Pulling manifests" |
| Tag list | `GET /v2/<name>/tags/list`, used to evaluate version constraints | distribution-spec `spec.md`, "Listing Tags" |

Helm stores charts in registries with its own reserved media types: config `application/vnd.cncf.helm.config.v1+json` and chart layer `application/vnd.cncf.helm.chart.content.v1.tar+gzip` (Helm's `pkg/registry/constants.go`). Because `+` is not legal in a tag, Helm pushes a chart version `1.2.3+build.4` with the tag `1.2.3_build.4`.

## Two ways to get manifests from a registry

| | OCI source | Helm source type with an OCI registry |
|---|---|---|
| Spec | `repoURL: oci://registry.example.com/team/app`, `path`, `targetRevision` | `repoURL: registry.example.com/charts` (no scheme), `chart: app`, `targetRevision` |
| Detected by | `IsOCI()`: `repoURL` starts with `oci://` | `IsHelm()`: `chart` is set; `IsHelmOciRepo` sees a scheme-less registry URL |
| Client | Argo CD's own OCI client, `util/oci/client.go`, built on the ORAS library (OCI Registry As Storage, a Go library for pushing and pulling arbitrary artifacts) | The `helm` binary: `helm pull oci://...` |
| What the artifact may contain | Any plain manifests, a Kustomize overlay, a Jsonnet program, or a Helm chart | A Helm chart only |
| Revision recorded in status | The manifest digest, `sha256:...` | The chart version |
| Repository credential | Repository Secret with `type: oci` and an `oci://` URL | Repository Secret with `type: helm` and `enableOCI: "true"` |
| Can apply `spec.source.helm` | Yes, if the extracted directory is a chart | Yes |

`runRepoOperation` in `reposerver/repository/repository.go` checks `IsOCI()` before `IsHelm()`, so a source with `repoURL: oci://...` always goes through the OCI client, even if `chart` is set. For an OCI artifact that holds a Helm chart, the upstream docs say `path` should be `.` (`docs/user-guide/oci.md`): the client moves the chart's top-level directory to the root of the extraction directory, so `Chart.yaml` is at `.`, and tool detection then picks Helm ([[01 - Application Sources and Tool Detection]]).

```mermaid
flowchart TD
    S["Application source"] --> Q1{"repoURL starts with oci://"}
    Q1 -->|"yes"| O["OCI client (ORAS): resolve to digest, pull, extract one layer"]
    Q1 -->|"no"| Q2{"chart set"}
    Q2 -->|"yes"| H["Helm client: index.yaml or OCI tags, helm pull"]
    Q2 -->|"no"| G["Git client: ls-remote, fetch, checkout"]
    O --> T["tool detection on the extracted path"]
    H --> HT["helm template"]
    G --> T
```

## Resolving the revision

`newOCIClientResolveRevision` creates a client and calls `ResolveRevision`, which in `util/oci/client.go` does this:

1. **Try the revision as a reference.** `resolveDigest` calls the ORAS repository's `Resolve` with the revision as given. A tag or a digest that exists returns the manifest's digest. This is a request to the registry every time; the repo server keeps no tag-to-digest cache. The advisory text for GHSA-w996-f2wq-x9c6 notes that resolving a tag does not download the manifest itself.
2. **If that fails and the revision is a semantic-version constraint** (for example `1.4.*` or `>=1.4.0 <2.0.0`, checked with `versions.IsConstraint`), list the tags with `GetTags`, turn every `_` back into `+`, pick the highest match with `versions.MaxVersion`, and resolve that tag to a digest.
3. **Otherwise** return the original error ("cannot get digest for revision ...").

The tag list is cached in Redis under `oci-tags|<repo>` for the revision cache expiration (default 3 minutes, `reposerver/cache/cache.go`, `SetOCITags`). A user-requested refresh, a sync and a hard refresh skip it (they set `NoRevisionCache` or `NoCache`, see [[04 - The Repo Server]]).

Two consequences follow:

- **A moved tag is seen on the next manifest request.** Because tag resolution is not cached, re-pushing `:latest` or `:1.4` changes the digest the next time the controller asks the repo server for manifests, and the digest is part of the manifest cache key, so the new content is rendered. This differs from Git, where branch resolution can be up to 3 minutes old on a periodic refresh.
- **Every manifest request costs a registry round trip.** Many Applications on one registry, refreshed often, can hit registry rate limits. `argocd_oci_request_total{request_type="resolve-revision"}` shows the rate.

The resolved digest is what Argo CD records as the sync revision and shows in history, so even an Application that tracks a tag has an exact, content-addressed record of what was deployed.

## Pulling and extracting

`runRepoOperation`'s OCI branch then calls `Extract`, which works in two stages, both in `util/oci/client.go`.

**Stage 1, download (only if not already cached).** The client computes a cache path from the repository URL and the digest, takes a per-path lock, and if no archive exists there:

- Fetches the manifest by digest, reading at most 4 MiB of it (`maxOCIManifestSize`). This cap is the fix for GHSA-w996-f2wq-x9c6 (an oversized manifest could exhaust repo-server memory; fixed in v3.3.15, v3.4.10, v3.5.4 and v3.6.0-rc2).
- Rejects manifests with more than 10 layers.
- Decides whether the artifact is a Helm chart: its config media type is `application/vnd.cncf.helm.config.v1+json`.
- Counts content layers. For a Helm chart, only layers of the Helm chart media type count (a provenance layer is ignored). For anything else, a content layer is one whose media type ends in `tar+gzip`, `tar.gzip` or `tar`; others (an attestation, a JSON blob) are skipped. Every counted layer's media type must be in the allowed list, and there must be **exactly one**.
- Copies the whole artifact into a local OCI layout with `oras.Copy` and stores it as a tar file at the cache path.

**Stage 2, extract (every time).** A custom ORAS store, `compressedLayerExtracterStore`, receives the blobs from the cached archive. The content layer is untarred (gzip or plain, by media type suffix) into a new randomised directory, with the extracted size limited by `--oci-manifest-max-extracted-size` (default `1G`, can be switched off with `--disable-oci-manifest-max-extracted-size`). For a Helm chart layer, the single top-level directory is required and its contents are moved to the root. Files are moved with `securejoin.SecureJoin` so no path can land outside the destination. Back in `runRepoOperation`, the out-of-bounds symlink check runs on the result unless `--allow-oob-symlinks` is set, then `path` is joined to the extraction root.

The allowed layer media types come from `--oci-layer-media-types` (environment variable `ARGOCD_REPO_SERVER_OCI_LAYER_MEDIA_TYPES`). In code the default is three types: `application/vnd.oci.image.layer.v1.tar`, `application/vnd.oci.image.layer.v1.tar+gzip` and `application/vnd.cncf.helm.chart.content.v1.tar+gzip` (`cmd/argocd-repo-server/commands/argocd_repo_server.go`). The user guide lists only the last two; the code wins.

> [!warning] Container images are not OCI sources
> An application image has several `tar+gzip` layers, so it fails with "expected only a single oci content layer, got N". A tag that points to an image index (a multi-platform list of manifests) is not unwrapped: the client decodes whatever the tag resolves to as an image manifest, finds no layers, and fails with "got 0". A zstd-compressed layer (`tar+zstd`) is not recognised as content either. Push manifests as their own single-layer artifact.

The cached archive at stage 1 has no expiry: it is keyed by digest, and a digest never changes meaning. A hard refresh calls `CleanCache`, which deletes it so it is downloaded again. The extracted directory from stage 2 is removed after each render.

## Building a compatible artifact

The upstream guide uses ORAS (`docs/user-guide/oci.md`). Pushing a directory produces exactly one `application/vnd.oci.image.layer.v1.tar+gzip` layer:

```
oras push registry.example.com/team/guestbook:1.4.0 .
```

Pushing a tarball you built yourself needs the media type spelled out:

```
tar -czvf archive.tar.gz -C manifests .
oras push registry.example.com/team/guestbook:1.4.0 archive.tar.gz:application/vnd.oci.image.layer.v1.tar+gzip
```

A chart pushed with `helm push` already has the Helm media types and works as an OCI source with `path: .`.

### Metadata shown in the UI

The UI's source panel can show standard OCI annotations from the artifact's manifest. `GetOCIMetadata` in `reposerver/repository/repository.go` reads `org.opencontainers.image.created`, `.authors`, `.documentation`, `.source`, `.version` and `.description`, and caches the result in Redis for the repository cache expiration (default 24 hours). The user guide also lists `title`, `url` and `revision`; at v3.6.3 the code does not read them (`url` is commented out with a TODO). Annotations are informational only: nothing in rendering or sync depends on them.

## Credentials and projects

A private registry needs a repository Secret of `type: oci` (or a credential template, see [[08 - Private Repositories and Credential Templates]]). The fields that matter are mapped by `Repository.GetOCICreds` in `pkg/apis/application/v1alpha1/repository_types.go`: `username` and `password` (sent as a static credential scoped to the registry host), `tlsClientCertData` and `tlsClientCertKey` (a TLS client certificate; TLS, Transport Layer Security, is the encryption layer of HTTPS), a CA (certificate authority) certificate from `argocd-tls-certs-cm` for the registry host, `insecure` (skip TLS verification) and `insecureOCIForceHttp` (plain HTTP). The `argocd repo add` reference shows the CLI form: `argocd repo add oci://registry.example.com/team --type oci --username ... --password ...`.

`TestRepo`, used when you add the repository, pings the registry's `/v2/` endpoint and, if that is refused with a client error (some registries refuse anonymous tokens without a repository scope), retries with a one-page tag listing scoped to the repository.

The Application's project must permit the source: `sourceRepos` patterns are glob-matched against the `oci://...` URL in `repoURL`, after the same URL normalisation `IsSourcePermitted` applies to Git URLs (`pkg/apis/application/v1alpha1/app_project_types.go`), so the entry must include the `oci://` prefix. When the artifact is a Helm chart with OCI dependencies, the controller adds the project's permitted OCI repositories and OCI credentials to the list it sends for dependency resolution (`GetRepoObjs` in `controller/state.go`), so those dependencies need to be permitted too.

## Limits and what OCI does not give you

- **No signature verification.** At v3.6.3, Argo CD's source integrity policies cover Git only (`SourceIntegrity` has just a `git` field, `pkg/apis/application/v1alpha1/source_integrity.go`). Pinning `targetRevision` to a digest guarantees which bytes are deployed, not who produced them. Verifying signatures needs an admission controller or a plugin ([[02 - Supply Chain and Source Integrity]]).
- **Not a Source Hydrator source.** The hydrator docs state that `oci://` repositories cannot be used as a `drySource` or as a hydration destination (`docs/user-guide/source-hydrator.md`, [[09 - The Source Hydrator]]).
- **Not a value-file source.** In a multi-source Application, `$ref` value files are resolved and checked out with the Git client only ([[06 - Multiple Sources]]).
- **ApplicationSets.** The ApplicationSet controller has an OCI generator that reads files and directories inside an artifact, the OCI counterpart of the Git generator (`docs/operator-manual/applicationset/Generators-OCI.md`), covered with the other generators in [[03 - SCM Provider, Pull Request and Other Generators]].

## Example

Asha's CI renders the `guestbook` manifests and pushes them as `registry.example.com/team-asha/guestbook:1.4.0` with ORAS. Ravi registers the registry once and creates an Application that follows the newest `1.4.x`, plus a production Application pinned by digest.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: registry-team-asha
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: repository
stringData:
  type: oci
  name: team-asha
  url: oci://registry.example.com/team-asha
  username: argocd-puller
  password: example-token
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  project: team-asha
  source:
    repoURL: oci://registry.example.com/team-asha/guestbook
    targetRevision: 1.4.*
    path: .
  destination:
    name: staging
    namespace: guestbook
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-prod
  namespace: argocd
spec:
  project: team-asha
  source:
    repoURL: oci://registry.example.com/team-asha/guestbook
    targetRevision: sha256:5b0bcabd1ed22e9fb1310cf6c2dec7cdef19f0ad69efa1f392e94a4333501270
    path: .
  destination:
    name: prod
    namespace: guestbook
```

What happens:

- `guestbook-staging`: `1.4.*` is not an existing tag, so `resolveDigest` fails, the constraint branch lists tags (or reads `oci-tags|registry.example.com/team-asha/guestbook` from Redis), picks the highest `1.4.x`, and resolves it to a digest. When CI pushes `1.4.1`, the next refresh that misses the tag cache picks it up.
- `guestbook-prod`: the digest resolves to itself, the archive is downloaded once and then reused from disk, and nothing changes until someone edits `targetRevision`. Promotion is a pull request that changes one digest.
- The project `team-asha` needs `oci://registry.example.com/team-asha/guestbook` (or a glob covering it) in `sourceRepos`.

> [!info] Built from `docs/user-guide/oci.md`, `docs/user-guide/commands/argocd_repo_add.md`, `util/oci/client.go` and `reposerver/repository/repository.go` at v3.6.3. The digest is the example manifest digest from the OCI image specification; the registry and credentials are illustrative.

## Under the hood

1. **`controller/state.go`, `GetRepoObjs`.** Lists Helm and OCI repositories and credentials, filters them by the project, and for an OCI source appends the permitted OCI repositories and credentials to the Helm lists (for chart dependencies). Calls `GenerateManifest` with the repository returned by `db.GetRepository` for the `oci://` URL.
2. **`reposerver/repository/repository.go`, `runRepoOperation`.** `source.IsOCI()` selects `newOCIClientResolveRevision`, which builds a client with `ociClientStandardOpts` (Redis tag cache, randomised OCI paths, extracted-size limit, metrics event handlers) and calls `ResolveRevision` with `noCache || noRevisionCache`. Then the referenced-sources step, the first cache check, the pending-request metric and the parallelism semaphore run as for every source. In the OCI branch, `noCache` triggers `CleanCache`; `Extract` returns the directory; the symlink check runs with log field `"oci image contains out-of-bounds symlink"` on failure; `apppathutil.Path` joins `path`; `operation` runs with the digest as both commit SHA and revision. There is no repository lock: every extraction has its own directory.
3. **`util/oci/client.go`, `NewClientWithLock`.** Strips `oci://`, creates an ORAS `remote.Repository`, sets plain HTTP from `InsecureHTTPOnly`, builds a TLS configuration (CA, client certificate, skip-verify), an HTTP transport with the repository's proxy settings, and an `auth.Client` with a static credential for the registry host. It also prepares the ping and one-page tag listing used by `TestRepo`.
4. **`resolveRevision` → `resolveDigest` / `GetTags` → `versions.MaxVersion`.** As described above; `getTags` holds a per-repository lock, reads or fills `oci-tags|<repo>`, and converts `_` to `+`.
5. **`extract`.** Per-path lock on the cache path (`getCachedPath` hashes `{"url": ..., "version": <digest>}` into a randomised path); on a miss, `getOCIManifest` (4 MiB `LimitReader`), layer checks, `saveCompressedImageToPath` (`oras.Copy` into an OCI layout, tarred to the cache path). Then `getOCIManifestFromCache` decides the Helm flag if needed, and `extractContentToManifestsDir` copies from the cached archive through `compressedLayerExtracterStore.Push`, which untars the content layer and moves files into place with `SecureJoin`.
6. **`GenerateManifests`.** Same as every source: tool detection on the extracted path, then Helm, Kustomize, a plugin or plain directory rendering, tracking metadata, cache write keyed by the digest.
7. **Metadata.** `GetOCIMetadata` (API server → repo server) reads the manifest annotations through `DigestMetadata` and caches them for the repository cache TTL.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `expected only a single oci content layer, got N` (N > 1) | Artifact is a container image or was pushed with several files as separate layers | Push one directory or one tarball, so there is one layer |
| `expected only a single oci content layer, got 0` | Layer media type not recognised as content (for example `tar+zstd`), or the tag points to an image index | Push with a `tar` or `tar+gzip` layer media type; push a single manifest, not an index |
| `oci layer media type ... is not in the list of allowed media types` | Custom layer media type | Add it to `--oci-layer-media-types` on the repo server, or push with a standard type |
| `expected no more than 10 oci layers, got N` | Artifact with many attached layers | Keep extra data out of the artifact |
| `cannot get digest for revision ...` | Tag does not exist, wrong `repoURL` (for example a missing namespace), or no credentials | Check the tag with your registry client; check the repository Secret matches the URL |
| `no version for constraints: ...` | No tag satisfies the semantic-version constraint (remember `_` stands for `+`) | Push a matching tag, or fix the constraint |
| Chart in a registry fails as an OCI source with `path` other than `.` | The chart's top directory was moved to the root | Use `path: .` |
| Registry rate-limit errors (`429`) during refresh storms | Every manifest request resolves the tag against the registry | Pin digests for stable environments, use webhooks instead of short polling, use a pull-through cache |
| A re-pushed tag deploys new content unexpectedly | Tags are resolved on every manifest request | Track digests or immutable version tags in environments that need change control |
| `oci image contains out-of-bounds symlinks. file: ...` | Artifact contains a symlink pointing outside the extraction directory | Remove it; do not enable `--allow-oob-symlinks` for untrusted artifacts |
| Repo server memory spike or OOM kill (out of memory: the kernel kills the container) from a hostile or broken registry, on versions without the fix (before v3.3.15, v3.4.10, v3.5.4 or v3.6.0-rc2 in each line) | Manifest read without a size limit (GHSA-w996-f2wq-x9c6) | Upgrade; restrict `sourceRepos` so tenants cannot point at arbitrary registries |
| Source Hydrator fails retrieving Git revision metadata | `oci://` used as `drySource` | Not supported; use a Git dry source |

## Debugging

- **Check the registry view.** Resolve the tag and inspect the manifest with your own registry client (for example `oras manifest fetch registry.example.com/team-asha/guestbook:1.4.0`) and look at the layer count and media types before suspecting Argo CD.
- **Read the condition.** Resolution and extraction errors appear in the Application's `ComparisonError` condition with the messages listed above.
- **Metrics (repo server).** `argocd_oci_request_total` and `argocd_oci_request_duration_seconds` by `repo` and `request_type` (`extract`, `resolve-revision`, `digest-metadata`, `get-tags`, `test-repo`); failures in `argocd_oci_extract_fail_total` and `argocd_oci_resolve_revision_fail_total` (labels `repo`, `revision`), `argocd_oci_digest_metadata_fail_total`, `argocd_oci_get_tags_fail_total` and `argocd_oci_test_repo_fail_total`.
- **Logs.** `took to get tags` with `seconds` and `repo` when the tag list is fetched; `oci metadata cache hit` or `cache miss` for UI metadata; a warning with `security` field `oci image contains out-of-bounds symlink` with `repo`, `digest` and `file`.
- **What is deployed.** `argocd app get <app>` shows the digest as the synced revision; history entries carry the digest too.
- **Force a re-download.** `argocd app get <app> --hard-refresh` deletes the cached archive (`CleanCache`) and bypasses the tag and manifest caches.

## When to use OCI sources

| Situation | Use | Why |
|---|---|---|
| CI already renders final manifests and you want immutable, per-release bundles | OCI source pinned by digest per environment | Content-addressed, cheap to replicate, promotion is a digest change |
| You consume a chart published to a registry and want Helm options | Helm source type with `enableOCI`, or OCI source with `path: .` | Both work; the Helm type records chart versions, the OCI type records digests and supports Kustomize or plain content too |
| You want reviewers to see the manifests that will be deployed | Git (plain manifests or the Source Hydrator), not an opaque artifact | A registry artifact is not reviewable in a pull request |
| You need signature verification enforced by Argo CD | Git with source integrity policies, or an external verifier | Argo CD verifies Git signatures only at v3.6.3 |
| Value files for a chart that lives elsewhere | Git `ref` source ([[06 - Multiple Sources]]) | `$ref` resolution uses Git only |
| Many Applications polling a rate-limited public registry with mutable tags | Digests, a pull-through cache, or Git | Each manifest request resolves the tag remotely |

## Sources

- `argo-cd` `docs/user-guide/oci.md` at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_repo_add.md` at v3.6.3
- `argo-cd` `docs/user-guide/source-hydrator.md` at v3.6.3 (OCI not supported as dry source or hydration destination)
- `argo-cd` `docs/operator-manual/applicationset/Generators-OCI.md` at v3.6.3
- `argo-cd` `docs/operator-manual/declarative-setup.md` at v3.6.3 (Helm OCI repositories with `enableOCI`)
- `argo-cd` `util/oci/client.go` at v3.6.3: `NewClientWithLock`, `testRepo`, `extract`, `getCachedPath`, `CleanCache`, `resolveRevision`, `getTags`, `resolveDigest`, `isContentLayer`, `isCompressedLayer`, `saveCompressedImageToPath`, `extractContentToManifestsDir`, `compressedLayerExtracterStore.Push`, `getOCIManifest`, `maxOCIManifestSize`, `helmOCIConfigType`, `helmOCILayerType`
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `runRepoOperation`, `newOCIClientResolveRevision`, `ociClientStandardOpts`, `GetOCIMetadata`, `ListOCITags`
- `argo-cd` `reposerver/cache/cache.go` at v3.6.3: `SetOCITags`, `ociTagsKey`, `SetOCIMetadata`
- `argo-cd` `reposerver/metrics/metrics.go` and `reposerver/metrics/ocihandlers.go` at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go` at v3.6.3: `--oci-layer-media-types`, `--oci-manifest-max-extracted-size`, `--disable-oci-manifest-max-extracted-size`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` (`IsOCI`, `IsHelm`, `IsHelmOci`), `repository_types.go` (`GetOCICreds`), `source_integrity.go` (`SourceIntegrity`) at v3.6.3
- `argo-cd` `util/helm/client.go` at v3.6.3: `IsHelmOciRepo`
- `argo-cd` `controller/state.go` at v3.6.3: `GetRepoObjs`
- OCI Image Format Specification v1.1.1: `manifest.md`, `media-types.md`, `descriptor.md`, `annotations.md`, https://github.com/opencontainers/image-spec/tree/v1.1.1 (read 2026-11-30)
- OCI Distribution Specification v1.1.1: `spec.md`, "Pulling manifests" and "Listing Tags", https://github.com/opencontainers/distribution-spec/tree/v1.1.1 (read 2026-11-30)
- Helm v4.3.2 source: `pkg/registry/constants.go` (Helm OCI media types), `pkg/registry/reference.go` (`+` to `_` in tags), https://github.com/helm/helm/tree/v4.3.2 (read 2026-11-30)
- GitHub security advisory GHSA-w996-f2wq-x9c6, "An oversized OCI manifest can exhaust repo-server memory", https://github.com/argoproj/argo-cd/security/advisories/GHSA-w996-f2wq-x9c6 (read 2026-11-30)

## Key takeaways

- An `oci://` source is pulled by Argo CD's own ORAS-based client; a `chart` with a scheme-less registry URL is pulled by Helm. `IsOCI()` is checked first.
- The artifact must have exactly one content layer (`tar`, `tar+gzip` or `tar.gzip` by suffix, in the allowed media-type list), at most ten layers, and a manifest under 4 MiB. Container images and image indexes do not qualify.
- Revisions resolve to a digest: tags and digests directly on every request, semantic-version constraints through a tag list cached for 3 minutes. The digest is the sync revision and the cache key.
- Downloaded archives are cached on disk by digest with no expiry; a hard refresh deletes them.
- Pin digests where change control matters; a re-pushed tag is picked up on the next manifest request.
- OCI gives content addressing, not provenance: Argo CD verifies signatures for Git only at v3.6.3.

## Common misconceptions

- **"I can point Argo CD at my application image."** Application images have several layers and fail the single-content-layer rule. Push manifests as their own artifact.
- **"`oci://` and `enableOCI` are two spellings of the same thing."** They select different code paths: Argo CD's OCI client versus the `helm` binary, recording a digest versus a chart version.
- **"Tags are cached like Git branches, so a re-push takes a few minutes to show up."** Tag-to-digest resolution is not cached at all; only the tag list used for constraints is.
- **"A digest pin means the artifact is trusted."** It means the bytes cannot change. Who produced them is a separate question Argo CD does not answer for OCI.
- **"The UI shows every standard OCI annotation."** At v3.6.3 the code reads six of them; `title`, `url` and `revision` are listed in the docs but not read.

## Self-check questions

1. A source has `repoURL: oci://registry.example.com/charts/podinfo`, `chart: podinfo` and `path: .`. Which client pulls it, and what revision is recorded?
2. Why does `targetRevision: 1.4.*` cause a tag-list request while `targetRevision: 1.4.0` does not?
3. CI re-pushes `:1.4.0` with different content. When does an Application tracking `1.4.0` see it, and why is that different from a Git tag moved to a new commit?
4. An artifact pushed with `oras push ... manifests.yaml values.json` fails. What error do you expect, and why?
5. Name three limits that protect the repo server from a hostile registry, with their defaults.
6. Why can an OCI artifact not provide `$values/...` files to a Helm source in the same Application?

> [!success]- Answers
> 1. Argo CD's OCI client, because `IsOCI()` is checked before `IsHelm()`. The recorded revision is the manifest digest. If the artifact is a chart, the chart directory is moved to the root and `path: .` finds `Chart.yaml`.
> 2. `ResolveRevision` first tries the revision as a reference. `1.4.0` exists as a tag and resolves directly. `1.4.*` is not a tag, so resolution fails, and because it is a valid constraint the client lists tags and picks the highest match.
> 3. On the next manifest request to the repo server, because tag resolution is never cached and the new digest changes the manifest cache key. A Git tag's resolution can come from the 3-minute refs cache on a periodic refresh.
> 4. ORAS stores each file as its own layer, so there are two layers. Depending on their media types, either both count as content ("expected only a single oci content layer, got 2") or neither does ("got 0"). Push a directory or one tarball instead.
> 5. Manifest read capped at 4 MiB (`maxOCIManifestSize`), at most 10 layers, extracted size limited by `--oci-manifest-max-extracted-size` (1G). Also the allowed layer media types, the `SecureJoin` file placement and the out-of-bounds symlink check.
> 6. The repo server resolves and checks out referenced sources with the Git client only (`resolveReferencedSources` and `runManifestGenAsync` call `newClientResolveRevision` and `checkoutRevision`), so a `ref` must be a Git repository.

## Exercises

1. Read `util/oci/client.go`, `extract` and `compressedLayerExtracterStore.Push`, and write down every condition under which extraction fails. Compare your list with the failure-mode table.
2. Take an artifact your CI already pushes. Fetch its manifest with your registry tooling and predict, before trying, whether Argo CD would accept it and what `path` you would use.
3. Design a promotion flow where CI pushes `guestbook:<semver>` and environments move by changing a digest in Git. Where do the digests live, who changes them, and what does an Image Updater or Kargo-style tool add? Compare with [[06 - Environments and Promotion Models]].
4. Estimate the registry request rate for 400 Applications on one registry with the default refresh interval, all tracking a mutable tag. Then estimate it with digests. Use `argocd_oci_request_total` on a real installation (optional) to check.

## What changed in your mental model?

Before: an OCI source is "Git, but in a registry". After: it is a different client with its own contract. A registry artifact is resolved to a digest on every request, must be a single-layer tarball of manifests, and is cached by digest forever. It gives exact, replicated, content-addressed releases, but not reviewability or provenance, and it does not plug into hydrator or value-file features that assume Git.

## Can you explain this to a teammate?

A teammate pushed the team's container image tag as an Argo CD source and got "expected only a single oci content layer, got 7". In two minutes, explain what an OCI source expects, why an application image is not that, and how to package manifests so Argo CD accepts them.

## Red-team this design

> Ravi's platform lets every team deploy from any registry: the `default` project keeps `sourceRepos: ['*']`. To support teams that publish zstd layers and custom media types, the repo server runs with `--disable-oci-manifest-max-extracted-size` and a long `--oci-layer-media-types` list. Production Applications track `:stable` tags so that "promotion is just a re-tag". The team considers this secure because "OCI artifacts are immutable".

What can go wrong?

> [!success]- Discussion
> - **Mutable tags in production:** anyone who can push `:stable` deploys to production without a Git change, review or record in Git; Argo CD notices on the next manifest request. Pin digests in Git and promote by pull request.
> - **"Immutable" is only true for digests:** tags move. Even digests say nothing about who built the artifact, and Argo CD does not verify OCI signatures; add an admission-time verifier.
> - **`sourceRepos: ['*']`:** any tenant can make the repo server pull from a registry they control, which is exactly the precondition for resource-exhaustion issues like GHSA-w996-f2wq-x9c6. Restrict sources per project.
> - **No extracted-size limit:** a small compressed layer can expand to fill the repo server's disk, stopping manifest generation for every Application. Keep the limit.
> - **Broad media-type list:** it does not help zstd (the content-layer test is by suffix and does not accept `tar+zstd`) and widens what the repo server will unpack. Standardise on `tar+gzip`.

## Common interview and system-design question

*"Would you deliver Kubernetes manifests from Git or from an OCI registry with Argo CD, and why?"* A strong answer separates intent from artifact: Git holds reviewed intent and history, a registry holds immutable, replicated release bundles. It explains how Argo CD consumes each (Git refs and checkouts versus digest resolution and single-layer extraction), what is recorded (commit SHA versus digest), the caching and rate-limit differences, and the gaps on the OCI side (no review in pull requests, no Argo CD signature verification, no hydrator or `$ref` support). Strong candidates propose a hybrid: CI renders and pushes an artifact, and a Git change that pins its digest per environment is the promotion step.

## What to build next

Package one of your applications as a single-layer OCI artifact in CI, record its digest in a Git file per environment, and sketch the pull request that promotes it. Then read [[06 - Multiple Sources]] to combine a registry-hosted chart with values from Git.

**Next:** [[06 - Multiple Sources]]
