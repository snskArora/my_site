#argocd #image-updater #supply-chain #secrets

# Registries and authentication

> [!abstract] What you will learn
> - How Image Updater decides which registry endpoint serves an image, and when you need a `registries.conf` entry.
> - Every registry setting (`api_url`, `prefix`, `defaultns`, `default`, `credentials`, `credsexpire`, `insecure`, `ca_file`, `ca_data`, `limit`, `tagsortmode`), with the defaults the code actually applies.
> - The four credential sources (`pullsecret:`, `secret:`, `env:`, `ext:`), registry-level versus image-level credentials, caching, and the namespace rules added in v1.3.0.
> - How registry webhooks trigger checks, how each registry's webhook is authenticated, and why a webhook can never choose the version.
> - How cosign signature verification gates an update, what it checks, and where its guarantee ends.
> - The failure modes and debugging commands for the registry side of the loop.

## The problem

Asha's images live in a private Harbor at `registry.example.com` with an internal certificate authority, the platform team mirrors a few public images to Quay, and one team pushes to a cloud registry whose tokens expire every twelve hours. Image Updater must list tags in all of them, often enough to be useful but not so often that it trips rate limits, with credentials that stay fresh, without being able to read secrets it should not, and ideally without polling at all when the registry can announce a push. Once it can see a new tag, the next question is whether to trust it: anyone who can push a tag matching the policy otherwise decides what runs next.

[[01 - Image Updater Architecture]] placed the registry in the update cycle and [[02 - Update Strategies and Write-Back Methods]] showed how tags are filtered. This chapter covers how the controller reaches registries, authenticates to them, gets notified by them, and verifies what they return.

## Finding the registry endpoint

Image references are parsed into a registry part, a repository and a tag. `GetRegistryEndpoint` (`registry-scanner/pkg/registry/endpoints.go` in argocd-image-updater v1.5.1) then picks an endpoint:

1. **No registry part** (for example `nginx` or `guestbook/web`): the default registry. Out of the box that is Docker Hub, because the built-in entry for `docker.io` in `registryTweaks` has `IsDefault: true`, API URL `https://registry-1.docker.io` and default namespace `library`. With a default namespace, a one-segment name such as `nginx` is looked up as `library/nginx` (`GetTags`).
2. **A configured prefix that equals the registry part**: that entry.
3. **Otherwise the longest configured prefix** that the string `<registry>/<repository>` starts with (`findRegistryEndpointByImage`).
4. **Otherwise an inferred endpoint**: API URL `https://<registry>`, no credentials, normal TLS verification, a rate limit of 20 requests per second (`inferRegistryEndpointFromPrefix`), added to the registry list for later cycles.

So most public and private registries work without configuration. You need a `registries.conf` entry when the API lives somewhere other than `https://<prefix>`, when the certificate is not publicly trusted, when you want registry-wide credentials, a different rate limit, or a different default registry. The docs list registries the project has tested: Docker Hub, the Docker Registry v2 reference implementation, Quay, JFrog Artifactory, GitHub Container Registry, GitHub Packages, GitLab Container Registry, Google Container Registry and Azure Container Registry (`docs/configuration/registries.md`).

> [!warning] Version note: credentials before v1.4.0
> The v1.4.0 release notes include "fix(registry): controller sends unauthenticated registry requests — registries.conf credentials AND per-image pullSecret never reach the wire". If you run an older 1.x release against private registries, expect authentication failures that configuration cannot fix.

## The registry configuration file

Registries are configured in YAML under the key `registries`, stored as the `registries.conf` key of the `argocd-image-updater-config` ConfigMap and mounted at `/app/config/registries.conf` (the default of `--registries-conf-path`). `ParseRegistryConfiguration` (`registry-scanner/pkg/registry/config.go`) reads it with strict unmarshalling, so an unknown or misspelled key is an error, and `SetupCommon` (`cmd/common.go`) then refuses to start with "could not load registry configuration". A missing file is only logged. Changes need a pod restart: "Argo CD Image Updater pod must be restarted for changes to the registries configuration to take effect."

| Key | Meaning | Default in code at v1.5.1 |
|---|---|---|
| `name` | Label for logs | Required (`registry name is missing`) |
| `api_url` | Registry API base URL | Required (`API URL must be specified`); the docs call it optional, the code does not |
| `prefix` | Image prefix this entry serves | At most one entry may omit it |
| `defaultns` | Implicit namespace for one-segment image names | None |
| `default` | Use this registry for images without a registry part | `false`; only one entry may be default |
| `credentials` | Registry-level credential reference (next section) | None |
| `credsexpire` | Lifetime of cached registry-level credentials, a Go duration such as `12h` | No expiry |
| `insecure` | Skip TLS certificate verification | `false` |
| `ca_file` / `ca_data` | Extra trusted CA, as a file path or inline PEM, added to the system pool | If both are empty, `/app/config/tls/<api hostname>` is used when it exists |
| `limit` | Requests per second to this registry | No limit when omitted (see below) |
| `tagsortmode` | `latest-first`, `latest-last` or `unsorted`: lets name-based ordering stand in for build dates | `unsorted` |

Two details where the code differs from the prose docs:

- **Rate limit.** The docs say "The default for all registries is 20 requests per second". In code, `NewRegistryEndpoint` turns a `limit` of zero or less into `RateLimitNone` (`math.MaxInt32`), so a configured entry without `limit` is unlimited. Only inferred endpoints get 20, and the built-in Docker Hub entry uses `RateLimitDefault`, which is 10. Set `limit` explicitly on every configured registry.
- **CA discovery.** The automatic lookup of `/app/config/tls/<hostname>` happens only in `newRegistryEndpointFromConfig`, so only for registries listed in `registries.conf`. The shipped Deployment mounts Argo CD's `argocd-tls-certs-cm` ConfigMap at `/app/config/tls`, so adding the registry's CA there under its hostname, as you would for Argo CD itself ([[08 - Private Repositories and Credential Templates]]), works once the registry has an entry. An inferred endpoint uses only the system trust store.

`insecure: true` skips both the CA lookup and verification. The docs say it "should not be used in production environments": anyone on the network path can then serve a fake tag list and fake manifests.

## Credentials

### Where credentials come from

A credential reference is a string in one of four forms, parsed by `ParseCredentialSource` and fetched by `CredentialSource.FetchCredentials` (`registry-scanner/pkg/image/credentials.go`):

| Reference | Reads | Format of the value |
|---|---|---|
| `pullsecret:<namespace>/<name>` | The `.dockerconfigjson` field of a Docker pull Secret, matched to the registry | Docker config JSON |
| `secret:<namespace>/<name>#<field>` | One field of a generic Secret | `<username>:<password>` |
| `env:<VARIABLE>` | An environment variable of the controller | `<username>:<password>` |
| `ext:<absolute path>` | The single line a script prints to stdout | `<username>:<password>` |

For `ext:`, the path must be absolute, the controller passes no arguments, and the command runs with a 10-second timeout (`argoexec.RunCommandExt` with `Timeout: 10 * time.Second`). The script has to exist in the container, mounted from a ConfigMap or copied by an init container. The docs show this pattern for Azure Container Registry with workload identity: a script that exchanges the federated token for an ACR refresh token, referenced as `credentials: ext:/app/auth/auth.sh` with `credsexpire: 1h`.

### Registry level versus image level

- **Registry level** (`credentials` in `registries.conf`) applies to every image from that registry unless the image overrides it. These credentials are cached on the endpoint: "read once on startup and then cached until `argocd-image-updater` is restarted", unless `credsexpire` is set, in which case they are re-fetched after that lifetime (`expireCredentials`). Use this for tokens from scripts, so the script does not run for every image.
- **Image level** (`commonUpdateSettings.pullSecret` in the `ImageUpdater`, at any of the three levels) overrides the registry's credentials for that image. These are read from their source on every cycle and never stored on the shared endpoint ("Image-specific pull secrets ... must not overwrite shared endpoint state", `setEndpointCredentialsInternal`), so a rotated Secret takes effect on the next cycle.

When a tag listing returns 401 or 403 while cached registry-level credentials are still inside their `credsexpire` window, `GetTags` clears the cache and returns `ErrCredentialsInvalid`, and `UpdateApplication` re-fetches the credentials and retries once ("credentials invalid (401/403), refetching and retrying once"). Concurrent fetches for the same registry and source are collapsed into one with a singleflight group.

### Namespace rules

The controller's own Kubernetes permissions are the first boundary: the shipped install lets it read Secrets only in the namespaces it has a Role in ([[01 - Image Updater Architecture]]). The docs say it plainly: "In its default configuration, Argo CD Image Updater can only read secrets from the same namespace where it is installed to."

Since v1.3.0, the CR adds a second boundary for image-level references. `UpdateApplication` (`pkg/argocd/update.go`) rejects a `pullSecret` that starts with `secret:` or `pullsecret:` and names a namespace other than the Application's (which is the CR's), logging "commonUpdateSettings.pullSecret namespace '...' differs from app namespace '...'" and skipping the image. The docs: "This prevents tenants from reading secrets they do not own." Cosign public keys are always read from the CR's namespace, and Git write-back Secrets follow the same rule ([[02 - Update Strategies and Write-Back Methods]]).

> [!danger] `env:` and `ext:` are not namespace-scoped
> The namespace check covers only `secret:` and `pullsecret:`. An image-level `pullSecret: env:<VARIABLE>` sends the value of any `<username>:<password>`-shaped environment variable of the controller as registry credentials, and `ext:<path>` runs any executable at that path in the controller's file system. Both go to whichever registry the CR's `imageName` names. In a multi-tenant setup where tenants may create `ImageUpdater` resources, decide whether that is acceptable, and keep secrets out of the controller's environment.

## Rate limits and registry cost

Every check lists tags; strategies that need metadata also fetch a manifest (and, for multi-arch images, the platform manifest and config) per remaining tag, bounded by `MaxMetadataConcurrency` (20) concurrent fetches. Docker Hub counts manifest pulls against its pull limits, which is why the docs advise against `newest-build` there. Metadata fetched for `newest-build` is cached in memory per registry endpoint, so a tag whose metadata was read once is not fetched again; `digest` results are never cached, because the point is to notice a re-pushed tag. The startup cache warm-up ([[01 - Image Updater Architecture]]) exists to fill this cache before the first real cycle. To reduce load: raise `--interval`, narrow `allowTags`, set `tagsortmode` for registries that return tags in time order, set a `limit`, and use webhooks so that polling can be infrequent.

## Webhooks

A webhook lets a registry announce a push so the controller does not wait for the next interval. It is off by default.

**Enabling.** With the `run` command, set `webhook.enable: "true"` in the ConfigMap (`ENABLE_WEBHOOK`, `--enable-webhook`); the server listens on port 8082 (`--webhook-port`) next to the normal polling. The separate `webhook` command runs only the webhook server, on port 8080 by default, without polling. The server has two paths, `/webhook` and `/healthz`, and runs only on the leader. The Service and Ingress in `config/networking` are not part of `install.yaml`, and the shipped NetworkPolicy admits webhook traffic only from namespaces labelled `webhooks: enabled`.

**What a webhook does.** `handleWebhook` (`pkg/webhook/server.go`) limits the body to 1 MiB, validates and parses the request with the handler for the registry type, answers `200 Webhook received and processing` at once, and processes the event in a goroutine: it lists every `ImageUpdater` and runs them with the event (`ProcessImageUpdaterCRs`). `parseImageList` then keeps only images whose registry and repository match the event. The tag in the event is logged but never used to choose the version: the normal registry query, strategy, constraint and verification still decide. A forged webhook can therefore cause extra registry traffic, but cannot make the controller deploy a version its policy would not pick.

**Choosing the handler.** The registry type comes from the `type` query parameter or the `X-Registry-Type` header: `docker.io`, `ghcr.io`, `harbor`, `quay.io`, `aliyun-acr`, `acr` or `cloudevents` (AWS ECR events transformed by EventBridge into CloudEvents, a standard envelope format for event data).

**Authentication.** Secrets live in the `argocd-image-updater-secret` Secret (`webhook.docker-secret`, `webhook.ghcr-secret`, `webhook.harbor-secret`, `webhook.quay-secret`, `webhook.aliyun-acr-secret`, `webhook.acr-secret`, `webhook.cloudevents-secret`). Since v1.3.0, `--webhook-require-secret` defaults to `true`, and `SetupWebhookServer` (`cmd/common.go`) registers only handlers that have a secret; a request for any other type fails with "invalid registry type".

| Registry | How the secret is checked (`pkg/webhook/*.go`) |
|---|---|
| GitHub Container Registry | HMAC-SHA256 of the body against `X-Hub-Signature-256` (`hmac.Equal`); only `package` events with action `published` and container packages |
| Harbor | `Authorization` header equals the secret (constant-time compare); only `PUSH_ARTIFACT` events |
| Azure Container Registry | `Authorization` header equals the secret, set as a custom header on the ACR webhook; only `push` actions |
| Docker Hub, Quay, Aliyun ACR | `secret` query parameter (constant-time compare) |
| CloudEvents (ECR via EventBridge) | `secret` query parameter or `X-Webhook-Secret` header |

The docs are frank about the query parameter method: "This is not the most secure method, it is just here for a small extra layer. Do not use a secret that is shared with other critical services for this method!" Query strings end up in proxy and ingress logs, so treat those secrets as low-value and rotate them.

**TLS and limits.** The webhook server uses TLS by default, minimum and maximum version 1.3, with the keypair from the `argocd-image-updater-tls` Secret mounted at `/app/config/webhook/tls/`; without one it generates a self-signed certificate in memory, which registries that verify certificates will reject. `--disable-tls` turns TLS off, and HTTP/2 is off unless `--enable-http2` is set. `webhook.ratelimit-allowed` (`--webhook-ratelimit-allowed`, default 0 meaning off) limits processing; the code creates the limiter with `ratelimit.Per(time.Hour)` (`cmd/common.go`), so the value is events per hour, although the ConfigMap example in `docs/configuration/webhook.md` describes it as per second. Excess events wait rather than being dropped.

## Signature verification

Since v1.3.0, Image Updater can refuse to write a new version unless the image carries a valid cosign signature. Cosign is the Sigstore project's tool for signing container images and storing the signatures in the registry next to them.

- **Configuration.** `imagesVerification.cosignKey` names a Secret and key holding a PEM-encoded ECDSA public key, in the CR's namespace. It can be set at the top of `spec`, on an `applicationRef`, or on an image; the most specific wins, and `enabled: false` opts one image out. The block's presence turns verification on (`enabled` defaults to `true`), and the CRD rejects `enabled: true` without `cosignKey`. Only key-based verification exists at v1.5.1: "Only cosign key-based verification is supported."
- **When it runs.** In `UpdateApplication`, after the candidate is chosen and found to differ from the spec, and before the spec is changed. On failure the image is skipped and an error counted ("Unable to verify image ... with public key"); other images and Applications continue.
- **How signatures are found.** `fetchTagSignatures` (`registry-scanner/pkg/image/verify.go`) resolves the tag's manifest digest, asks the OCI Referrers API (`GET /v2/<repo>/referrers/<digest>`, from version 1.1 of the OCI Distribution Specification) for Sigstore bundle artifacts, and falls back to cosign's tag-based storage, trying both `sha256-<hex>` and the legacy `sha256-<hex>.sig`. It accepts the Sigstore bundle format and the older simple-signing format, and checks that the signed payload names the same manifest digest.
- **Where the guarantee ends.** Verification checks the digest the tag pointed to at check time. With name-based strategies the controller then writes the tag, not the digest ([[02 - Update Strategies and Write-Back Methods]]), so if the tag is re-pointed afterwards, nodes pull unverified content under a name that was verified. Sign by digest as the docs advise, make tags immutable in the registry, and add admission-time verification in the workload clusters if you need an end-to-end guarantee ([[03 - Supply Chain and Source Integrity]]).

## Authentication to Kubernetes

The controller authenticates to the Kubernetes API with the token of its ServiceAccount, `argocd-image-updater-controller`. Every Secret it reads (pull secrets, generic secrets, Git write-back secrets, cosign keys, Argo CD repository credentials) is read with that identity, so its Roles define the outer limit of what any CR can reach (`docs/basics/authentication.md`, "Authentication to Kubernetes").

## Example

Harbor at `registry.example.com` uses an internal CA and sends webhooks; Quay mirrors are public. Registry-wide credentials for Harbor come from a robot account Secret, and the guestbook image must be signed.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-image-updater-config
  namespace: argocd
data:
  webhook.enable: "true"
  webhook.ratelimit-allowed: "600"
  registries.conf: |
    registries:
    - name: Example Harbor
      prefix: registry.example.com
      api_url: https://registry.example.com
      credentials: pullsecret:argocd/harbor-robot-image-updater
      credsexpire: 12h
      limit: 15
    - name: Quay
      prefix: quay.io
      api_url: https://quay.io
      limit: 10
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-tls-certs-cm
  namespace: argocd
data:
  registry.example.com: |
    -----BEGIN CERTIFICATE-----
    <internal CA certificate>
    -----END CERTIFICATE-----
---
apiVersion: v1
kind: Secret
metadata:
  name: argocd-image-updater-secret
  namespace: argocd
type: Opaque
stringData:
  webhook.harbor-secret: "<long random value, also set in Harbor's webhook Auth Header>"
```

The `ImageUpdater` for the guestbook, with verification on for the whole CR:

```yaml
apiVersion: argocd-image-updater.argoproj.io/v1alpha1
kind: ImageUpdater
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  imagesVerification:
    cosignKey:
      secretName: guestbook-cosign-pub
      key: cosign.pub
  writeBackConfig:
    method: "git:secret:guestbook-git-writer"
    gitConfig:
      branch: main
      writeBackTarget: "kustomization"
  applicationRefs:
    - namePattern: "guestbook-staging"
      images:
        - alias: guestbook
          imageName: "registry.example.com/guestbook:~1.4"
        - alias: redis
          imageName: "quay.io/example-mirror/redis:~7.2"
          imagesVerification:
            enabled: false
```

Harbor's webhook policy points at `https://image-updater.example.com/webhook?type=harbor` with the same value in its auth header. When CI pushes `guestbook:1.4.4`, Harbor sends `PUSH_ARTIFACT`; the controller checks the `Authorization` header, matches the `guestbook` image, lists tags with the robot account (CA trusted through `argocd-tls-certs-cm`), picks `1.4.4`, finds a cosign signature for its digest through the Referrers API, verifies it with `guestbook-cosign-pub`, and commits. The Redis mirror is updated without verification.

> [!info] Built from
> `docs/configuration/registries.md`, `docs/basics/authentication.md`, `docs/configuration/webhook.md` and `docs/configuration/images.md` ("Image Signature Verification") in argocd-image-updater v1.5.1, and `registry-scanner/pkg/registry/config.go` for the `limit` default. Not executed for this book.

## Under the hood

In the order the code runs, argocd-image-updater at v1.5.1:

1. **Startup, `cmd/common.go`, `SetupCommon`.** If `registries.conf` exists, `registry.LoadRegistryConfiguration` parses it (`ParseRegistryConfiguration`, strict YAML and validation), builds each endpoint with `newRegistryEndpointFromConfig` (CA discovery with `discoverArgoCDCAFile`, `loadRootCAs`), adds it with `AddRegistryEndpoint`, and sets the default with `SetDefaultRegistry`. With webhooks enabled, `SetupWebhookServer` registers handlers and creates the hourly rate limiter.
2. **Per image, `pkg/argocd/update.go`, `UpdateApplication`.** `registry.GetRegistryEndpoint`, the cross-namespace `pullSecret` check, `rep.SetEndpointCredentials` (singleflight, expiry, `ParseCredentialSource`, `FetchCredentials`), `NewRegFN` (`registry.NewClient` with the endpoint's transport and limiter).
3. **`registry-scanner/pkg/registry/registry.go`, `GetTags`.** `NewRepository`, `Tags`, the 401/403 cache invalidation, filters, and metadata fetches through `ManifestForTag` and `TagMetadata` with the per-endpoint cache.
4. **`registry-scanner/pkg/registry/endpoints.go`, `GetTransport`.** One cached `http.Transport` per endpoint for 30 minutes, with `RootCAs` from the CA settings, `InsecureSkipVerify` when `insecure`, proxy from the environment, and connection limits (10 per host).
5. **Verification, `registry-scanner/pkg/image/verify.go`, `VerifyWithPublicKey`.** `fetchTagSignatures` (Referrers, then `fetchSigsFromFallbackTag`), `extractSigsFromManifest`, then key verification of each candidate until one matches.
6. **Webhooks, `pkg/webhook/server.go`.** `handleWebhook` (body limit, `WebhookHandler.ProcessWebhook` with `detectRegistryType`, the handler's `Validate` and `Parse`), then `processWebhookEvent`, which lists CRs and calls `ProcessImageUpdaterCRs` with the event; `parseImageList` filters images by registry and repository.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Controller exits at start with "could not load registry configuration" | Misspelled key or invalid entry in `registries.conf` (strict parsing), missing `api_url`, two defaults | Fix the YAML; test with `argocd-image-updater test --registries-conf-path` |
| `x509: certificate signed by unknown authority` against a private registry | Registry not in `registries.conf`, so `/app/config/tls/<host>` is never consulted | Add an entry; put the CA in `argocd-tls-certs-cm` under the API hostname or use `ca_file` / `ca_data`; restart |
| Registry starts rejecting requests with 429 after adding an entry | Configured entry without `limit` is unlimited | Set `limit` |
| Docker Hub pull limit errors | `newest-build` or `digest` fetch manifests; anonymous access | Use `semver`, authenticate, mirror, or use webhooks with a longer interval |
| Updates stop after a credential rotation | Registry-level credentials cached until restart | Set `credsexpire`, restart, or use image-level `pullSecret` |
| `commonUpdateSettings.pullSecret namespace ... differs from app namespace` | Image-level reference to another namespace's Secret | Copy the Secret into the CR's namespace, or use registry-level credentials |
| `could not fetch secret ... from namespace` | Controller has no Role in that namespace, or the Secret does not exist | Fix RBAC or the reference |
| ext script credentials fail intermittently | Script slower than 10 seconds, or prints more than one line | Speed up or cache in the script; use registry level with `credsexpire` |
| Webhook returns 400 "invalid registry type" | No secret configured for that type while `--webhook-require-secret` is true, or wrong `type` | Configure the secret; check the `type` value |
| Registry shows webhook delivery failures with certificate errors | Self-signed fallback certificate, or TLS 1.3-only server and an older client | Provide `argocd-image-updater-tls`; adjust `--tlsminversion` |
| Webhooks arrive but nothing updates | Image's registry or repository does not match the event (for example a mirror prefix), or the policy rejects the new tag | Compare event and `imageName` in debug logs; remember the policy still decides |
| "Unable to verify image ... with public key" | Image unsigned, signed by another key, or signature stored where the registry exposes neither Referrers nor the fallback tags | Sign by digest with the configured key; check `cosign verify` locally |
| Verified tag later runs different content | Tag re-pointed after verification; name-based strategies write tags | Immutable tags, digest strategy, admission-time verification |

## Debugging

- **Test a registry from the controller's point of view.** `kubectl -n argocd exec deploy/argocd-image-updater-controller -- /manager test registry.example.com/guestbook --registries-conf-path /app/config/registries.conf --semver-constraint '~1.4'`. Add `--credentials pullsecret:argocd/harbor-robot-image-updater` to test a credential reference, `--platforms linux/arm64` for multi-arch, and `--rate-limit` to override the limit (`cmd/test.go`). In the shipped image the binary is `/manager` (`Dockerfile`); outside the cluster it is `argocd-image-updater`. The command changes nothing.
- **Startup logs.** `Loaded N registry configurations from /app/config/registries.conf`, or `Registry configuration not found or is a directory, using default configuration`.
- **Per image, at `debug`.** `Inferred registry from prefix ... to use API ...`, `Using canonical image name 'library/nginx' for image 'nginx'`, `Cache hit for ...`, `expired credentials for registry ...`, `credentials invalid (401/403), refetching and retrying once`, `Could not set registry endpoint credentials`, `Could not get tags from registry`, `taglistsort is set to '...' but update strategy '...' requires metadata`.
- **Webhooks.** `Received valid webhook event` with `webhook_registry`, `webhook_repository` and `webhook_tag` fields; `Processing webhook event for ...`; `Image ... matches webhook event`; at debug, `Registry mismatch for image` or `Repository mismatch for image`. At startup, `Registered Harbor webhook handler` per configured secret, or the warning that secrets are not required.
- **Verification, at `debug`.** `Fetching cosign signature for ...`, `OCI Referrers API unavailable for tag ... will try tag-based fallback`, `Found N cosign signature(s) via tag-based fallback ...`, `Verifying cosign signature for ...`.
- **Cross-check with cosign.** `cosign verify --key cosign.pub registry.example.com/guestbook@sha256:<digest>` from a workstation shows whether the signature exists independently of Image Updater (`docs/configuration/images.md`).

## When to use each option

| Situation | Use | Why |
|---|---|---|
| Public registry, public images | Nothing; inferred endpoint | Defaults work |
| Private registry with internal CA | `registries.conf` entry plus CA in `argocd-tls-certs-cm` | Discovery only applies to configured entries |
| One credential for the whole registry | Registry-level `credentials` with `credsexpire` | Cached, one place to rotate |
| Different teams' repositories need different credentials | Image-level `pullSecret` in each team's namespace | Read each cycle, scoped to the CR's namespace |
| Short-lived cloud tokens | `ext:` script at registry level with `credsexpire` shorter than the token lifetime | Script runs once per lifetime |
| Registry supports signed webhooks (GHCR HMAC, Harbor or ACR auth header) | Webhooks with a longer polling interval | Fast reaction, less polling, authenticated |
| Registry supports only query-parameter secrets | Webhooks with a dedicated low-value secret and network restrictions, or polling only | The secret leaks into logs easily |
| Images must be signed before they deploy | `imagesVerification` plus immutable tags plus admission control in workload clusters | Image Updater checks at write time only |

## Sources

- argocd-image-updater v1.5.1 docs: `docs/configuration/registries.md`, `docs/basics/authentication.md`, `docs/configuration/webhook.md`, `docs/configuration/images.md` ("Specifying pull secrets", "Image Signature Verification"), `docs/install/testing.md`: https://github.com/argoproj-labs/argocd-image-updater/tree/v1.5.1/docs
- argocd-image-updater `registry-scanner/pkg/registry/endpoints.go` at v1.5.1: `registryTweaks`, `RateLimitDefault`, `NewRegistryEndpoint`, `inferRegistryEndpointFromPrefix`, `findRegistryEndpointByImage`, `GetRegistryEndpoint`, `GetTransport`
- argocd-image-updater `registry-scanner/pkg/registry/config.go` (`newRegistryEndpointFromConfig`, `discoverArgoCDCAFile`, `loadRootCAs`, `ParseRegistryConfiguration`, `RegistryConfiguration`) and `registry-scanner/pkg/registry/registry.go` (`GetTags`, `SetEndpointCredentials`, `setEndpointCredentialsInternal`, `expireCredentials`, `MaxMetadataConcurrency`) at v1.5.1
- argocd-image-updater `registry-scanner/pkg/image/credentials.go` (`ParseCredentialSource`, `FetchCredentials`, `parseDockerConfigJson`) and `registry-scanner/pkg/image/verify.go` (`VerifyWithPublicKey`, `fetchTagSignatures`, `fetchSigsFromFallbackTag`, `extractSigsFromManifest`) at v1.5.1
- argocd-image-updater `pkg/argocd/update.go` (`UpdateApplication`), `pkg/argocd/argocd.go` (`newImageFromImagesVerification`, `parseImageList`), `pkg/webhook/server.go` (`handleWebhook`, `processWebhookEvent`), `pkg/webhook/webhook.go` (`ProcessWebhook`, `detectRegistryType`, `maxWebhookBodySize`), `pkg/webhook/ghcr.go`, `harbor.go`, `acr.go`, `docker.go`, `quay.go`, `aliyun_acr.go`, `cloudevents.go`, `cmd/common.go` (`SetupCommon`, `SetupWebhookServer`), `cmd/run.go` (webhook flags), `cmd/test.go`, `config/manager/manager.yaml`, `config/network-policy/allow-webhook-traffic.yaml` at v1.5.1
- argocd-image-updater release notes v1.3.0 and v1.4.0: https://github.com/argoproj-labs/argocd-image-updater/releases (read 2026-11-30)
- OCI Distribution Specification v1.1, Referrers API: https://github.com/opencontainers/distribution-spec/blob/v1.1.0/spec.md
- CloudEvents v1.0.2 specification: https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md

## Key takeaways

- Most registries need no configuration: the endpoint is inferred as `https://<registry>`. Configure an entry for private CAs, custom API URLs, registry-wide credentials, limits or a different default.
- `registries.conf` is parsed strictly, requires a restart to change, and a configured entry without `limit` is unlimited, contrary to the docs.
- Registry-level credentials are cached until restart or `credsexpire`; image-level `pullSecret` is re-read each cycle.
- `secret:` and `pullsecret:` image references must stay in the CR's namespace; `env:` and `ext:` are not namespace-scoped.
- Webhooks only trigger a check; the policy still picks the version. Secrets are required by default since v1.3.0, but Docker Hub, Quay, Aliyun and CloudEvents use query parameters.
- Cosign key verification gates the write, not the pull; pair it with immutable tags and admission control.

## Common misconceptions

- **"A webhook tells Image Updater which tag to deploy."** The tag in the event is ignored for the decision.
- **"The default rate limit is 20 requests per second."** Only for inferred endpoints; configured ones without `limit` are unlimited and Docker Hub's built-in entry is 10.
- **"Adding my CA to `argocd-tls-certs-cm` is enough."** Only when the registry has a `registries.conf` entry.
- **"Rotating the pull Secret is picked up automatically."** Only for image-level references or with `credsexpire`.
- **"Signature verification means only signed images run."** It means only signed tags are written; what nodes pull later depends on tag immutability.

## Self-check questions

1. An image is `registry.example.com/team-a/web:~2.0` and `registries.conf` has entries with prefixes `registry.example.com` and `registry.example.com/team-a`. Which entry serves it, and why?
2. A `registries.conf` entry has no `limit`. What request rate applies, and what did the docs lead you to expect?
3. A team rotates the robot account password in `pullsecret:argocd/harbor-robot` used as registry-level credentials with no `credsexpire`. What happens over the next hours?
4. A CR in namespace `team-b` sets `pullSecret: "pullsecret:team-a/robot"`. What does the controller do?
5. An attacker who can reach the webhook endpoint sends a valid-looking Quay payload for `quay.io/example/web:9.9.9` without the secret. What happens? With the secret?
6. Why can a cosign-verified update still lead to unverified content running?

> [!success]- Answers
> 1. The exact registry part `registry.example.com` is looked up first in the registry map, so the `registry.example.com` entry is returned directly when it exists; the longest-prefix search in `findRegistryEndpointByImage` only runs when there is no exact match. The `team-a` entry would only win for an image whose registry part has no exact entry.
> 2. No limit: `NewRegistryEndpoint` maps a limit of zero to `RateLimitNone`. The docs say 20 requests per second is the default for all registries.
> 3. The old password stays cached on the endpoint. Tag listing gets 401; because `credsexpire` is not set, the invalidation path (which requires a validity window) does not trigger, so errors continue until the controller restarts. Set `credsexpire` or use image-level references.
> 4. It logs that the `pullSecret` namespace differs from the app namespace, counts an error, and skips that image; the Secret is never read.
> 5. Without the secret, the Quay handler's `Validate` fails ("missing webhook secret") and the server returns 400. With the secret, the controller runs a check for images in `quay.io/example/web`, lists tags itself and applies the policy; `9.9.9` is chosen only if it really exists and satisfies the constraint and verification.
> 6. Verification checks the digest the tag pointed to at check time, but name-based strategies write the tag. If the tag is re-pointed later, nodes pull the new content under the verified name.

## Exercises

1. Read `GetRegistryEndpoint` and `findRegistryEndpointByImage` in `endpoints.go`. Design a `registries.conf` for a company with Harbor, an Artifactory remote that proxies Docker Hub, and GHCR, and predict which entry serves each of five image references.
2. Read `setEndpointCredentialsInternal` and `GetTags`. Draw the state of the endpoint's cached username and password across a credential rotation with and without `credsexpire`.
3. Write the NetworkPolicy, Ingress and webhook secrets for Harbor and Docker Hub webhooks, and justify which one you would accept in production and why.
4. Design end-to-end image signature enforcement for `prod`: what Image Updater verifies, what the registry enforces, and what an admission controller in the workload cluster checks. Identify every gap.
5. Read `ParseCredentialSource` and the `pullSecret` namespace check in `UpdateApplication`. List the inputs that check is meant to cover and test your reasoning against each credential form.

## What changed in your mental model?

Before: Image Updater "talks to the registry". After: each image maps to an endpoint, inferred or configured, with its own TLS trust, rate limit, tag cache and cached credentials. Credentials come from four sources with different caching and namespace rules, webhooks are authenticated triggers rather than instructions, and signature verification is a write-time gate whose strength depends on tag immutability. The prose docs and the code disagree on rate-limit defaults and webhook rate units; the code is what runs.

## Can you explain this to a teammate?

A teammate asks: "Can we just turn on webhooks for Docker Hub so updates are instant, and skip signing because we trust our CI?" In two minutes, explain what the Docker Hub webhook secret protects (and what it does not), why the webhook cannot choose a version, and what signing adds that trusting CI does not.

## Red-team this design

> The platform team adds `registries.conf` entries for Harbor (no `limit`, `insecure: true` "until the CA is sorted"), sets registry-level credentials from a script without `credsexpire` to save API calls, and enables webhooks for every registry with `--webhook-require-secret=false` "because Docker Hub cannot sign anyway". Tenants may create `ImageUpdater` resources in their namespaces, and the controller's Deployment has `HARBOR_ADMIN=admin:<password>` in its environment for a maintenance script. Verification is enabled only for `prod`.

What can go wrong?

> [!success]- Discussion
> - **`insecure: true`:** anyone on the path can serve fake tags and manifests; with name-based strategies the controller then writes whatever tag the fake list offers. Fix the CA via `argocd-tls-certs-cm` now.
> - **No `limit`:** the entry is unlimited, so a large fleet or a burst of webhooks can hammer Harbor.
> - **Script credentials without `credsexpire`:** the token is fetched once and never refreshed, so updates stop when it expires and the 401 invalidation path does not fire without a validity window.
> - **`--webhook-require-secret=false`:** every handler accepts unauthenticated requests. The version is still chosen by policy, but anyone can trigger full runs of every CR, which multiplies registry load and is an easy denial of service.
> - **`HARBOR_ADMIN` in the environment plus tenant-writable CRs:** a tenant can set `pullSecret: env:HARBOR_ADMIN` with `forceUpdate: true` and an `imageName` on a registry they control, and the controller sends the admin credentials there. Keep secrets out of the controller's environment, and restrict who can write `ImageUpdater` resources.
> - **Verification only in prod:** an unsigned or malicious image runs in staging first, and if prod promotion copies staging's tag by another path, prod's verification is the only line. Verify everywhere, and add admission-time checks in clusters.

## Common interview and system-design question

*"How do you let an automated updater talk to private registries securely?"* A strong answer covers endpoint configuration (TLS trust through a shared CA bundle, never `insecure`), least-privilege read-only registry credentials, scoped per team where needed, with rotation (`credsexpire` or per-image references), rate limits, webhooks authenticated with HMAC or header secrets as triggers only, and signature verification with immutable tags. Strong candidates point out that the updater's Kubernetes identity bounds which Secrets any configuration can reach, that tenants able to configure the updater can steer where credentials are sent, and that write-time verification needs admission-time verification to close the gap.

## What to build next

Read [[04 - Promotion Pipelines]], which steps back from Image Updater and compares it with CI-driven commits and the Argo CD source hydrator as ways to move a release through `staging` and `prod`.

**Next:** [[04 - Promotion Pipelines]]
