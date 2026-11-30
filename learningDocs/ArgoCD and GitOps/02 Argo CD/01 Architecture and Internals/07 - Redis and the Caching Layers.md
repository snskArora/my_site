#argocd #argocd-core #scaling #troubleshooting

# Redis and the caching layers

> [!abstract] What you will learn
> - Every cache Argo CD keeps at v3.6.3, which process owns it, and which of them live in Redis versus in a process's memory or on disk.
> - The exact shape of a Redis key and value: the key families, the version suffix, the optional prefix, gzip, JSON and the time to live each family gets.
> - How the controller and the API server use Redis as a message bus for live resource trees and token revocation, not just as a store.
> - Why the controller keeps a second, in-memory copy of what it writes, and the surprising consequence after Redis loses its data.
> - How the three shipped Redis topologies work (single pod, Sentinel behind HAProxy, external Redis) and how authentication, TLS and NetworkPolicy protect them.
> - Why "Redis is only a cache" is true for availability but false for security, with the advisory that proved it.
> - How to inspect, size and troubleshoot the cache with metrics, logs and `redis-cli`.

## The problem

Argo CD reconciles thousands of applications against Git and live clusters, and almost every step is expensive: resolving a branch name needs a call to the Git server, rendering a Helm chart takes seconds, and the resource tree of a large application can be megabytes. Doing this work again for every UI click and every three-minute refresh would melt the repo server and the Git provider. So Argo CD caches aggressively, in several places at once.

That raises the questions an operator meets in practice. Which cache answers this request? Is it safe to delete Redis? Why does the UI say `cache: key is missing` after a Redis restart when the controller is healthy? Can two Argo CD instances share one Redis? What does an attacker gain by reaching port 6379? This chapter answers them from the source at the pinned tag. [[01 - Argo CD Architecture Overview]] placed Redis on the map; [[04 - The Repo Server]] explained the manifest cache key and its error caching; [[05 - The Application Controller]] explained when the controller reuses cached diffs; [[06 - The Cluster Cache]] covered the in-memory cache of live cluster state. Here you get the whole caching picture and the Redis layer in depth.

## The caching layers on one page

Redis (an in-memory key-value store) is only one of five caches. Knowing which layer holds a piece of data tells you what clears it and what happens when it is lost.

| Layer | Where it lives | Owner | What it holds | Lost when | Effect of loss |
|---|---|---|---|---|---|
| Shared cache | Redis | Repo server, controller, API server | Generated manifests, Git references, app details, resource trees, managed-resource diffs, cluster info, revoked token IDs, OIDC tokens | Redis restarts (no persistence) or keys expire | Regeneration load, UI views empty until rewritten, SSO users must log in again |
| Controller write-through copy | Controller process memory (`util/cache/twolevelclient.go`) | Controller | A copy of every app-state value the controller last wrote or read | Controller restarts, entry expires | One extra Redis write per key |
| Cluster cache | Controller process memory (gitops-engine `pkg/cache`) | Controller | Every watched live object in every managed cluster | Controller restarts | Full re-list of every cluster; see [[06 - The Cluster Cache]] |
| Repository clones | Repo server's `/tmp` volume | Repo server | One working copy per repository URL | Pod replaced | Re-clone; see [[04 - The Repo Server]] |
| Informer caches and token state | API server process memory | API server | Applications, projects, cluster secrets, settings, the revoked-token set | Restart | Re-list from Kubernetes and re-scan Redis |

Three components never touch Redis at all: the ApplicationSet controller, the notifications controller and the commit server have no Redis flags and no `REDIS_*` variables in their manifests. The shipped `argocd-redis-network-policy` admits only `argocd-server`, `argocd-repo-server` and `argocd-application-controller`.

```mermaid
flowchart LR
    RS["argocd-repo-server"] -->|"mfst, git-refs, appdetails and other repo keys"| R[("Redis")]
    C["application-controller"] -->|"resource trees, managed resources, cluster info"| R
    C -.->|"PUBLISH on tree change"| R
    S["argocd-server"] -->|"reads trees, diffs, cluster info"| R
    S -->|"revoked tokens, OIDC tokens, repo connection state"| R
    R -.->|"SUBSCRIBE: tree changed, token revoked"| S
    S -->|"webhook: moves manifest entries"| R
    C --- M1["in-memory copy of written values"]
    C --- CC["cluster cache of live objects"]
    RS --- D["repository clones on /tmp"]
```

## What a key and a value look like

### The key

Almost every value is written through `util/cache/cache.go`, type `Cache`, whose `generateFullKey` appends the cache format version:

```text
<ARGOCD_REDIS_KEY_PREFIX><key>|<CacheVersion>[.gz]
```

- `CacheVersion` is the constant `"1.8.3"` in `common/common.go`. It changes only when the stored format changes, and when it does every old key becomes unreachable at once, so an upgrade that bumps it starts with a cold cache.
- The prefix comes from `ARGOCD_REDIS_KEY_PREFIX` (`redis.key.prefix` in `argocd-cmd-params-cm`, default empty), read in `util/cache/redis.go`, `NewRedisCache`, and prepended in `redisCache.getKey`.
- The `.gz` suffix is added by `getKey` whenever compression is `gzip`, which is the default. Compression is part of the key name, so a reader configured with `none` looks for a different key than a writer configured with `gzip` and simply misses.

### The key families

| Key (before suffixes) | Written by | Read by | Time to live | Source |
|---|---|---|---|---|
| `mfst|<tracking>|<app>|<revision>|<namespace>|<hash>|<integrity>[|<installationID>]` | Repo server | Repo server; API server webhook handler (renames it) | `--repo-cache-expiration`, 24h | `reposerver/cache/cache.go`, `manifestKey.String` |
| `git-refs|<repo URL>` | Repo server | Repo server | `--revision-cache-expiration`, 3m, or `timeout.reconciliation` when set (lock value: `--revision-cache-lock-timeout`, 10s, written with `SETNX`) | `SetGitReferences`, `TryLockGitRefCache` |
| `helm-index|<repo>`, `oci-tags|<repo>` | Repo server | Repo server | 3m (revision expiration) | `SetHelmIndex`, `SetOCITags` |
| `appdetails|<revision>|<hash>|<tracking>`, `ldir|<repo>|<revision>` | Repo server | Repo server (for the API server and UI) | 24h | `SetAppDetails`, `SetApps` |
| `revisionmetadata|…`, `chartdetails|…`, `ocimetadata|…` | Repo server | Repo server | 24h | `SetRevisionMetadata` and siblings |
| `gitfiles|…`, `gitdirs|…`, `ocifiles|…`, `ocidirs|…`, `gitFilesChanges|…` | Repo server | Repo server (ApplicationSet Git generators, `manifest-generate-paths`) | 24h | `SetGitFiles` and siblings |
| `app|resources-tree|<app>[|<shard>]` | Controller | API server (UI tree, `WatchResourceTree`), controller | `--app-state-cache-expiration`, 1h | `util/cache/appstate/cache.go`, `SetAppResourcesTree` |
| `app|managed-resources|<app>` | Controller | Controller (diff cache), API server (diff view) | 1h | `SetAppManagedResources` |
| `cluster|info|<server URL>` | Controller (every 10s), API server | API server, webhook handler, `argocd admin cluster stats` | Fixed 10 minutes (`clusterInfoCacheExpiration`) | `SetClusterInfo` |
| `repo|<repo>|<project>|connection-state` | API server | API server | `--connection-status-cache-expiration`, 1h | `server/cache/cache.go`, `SetRepoConnectionState` |

`<app>` is the application's instance name, which is namespace-qualified (`namespace_name`) for applications outside the control-plane namespace ([[05 - Applications in Any Namespace]]). The manifest key parts are explained in [[04 - The Repo Server]]; this chapter does not repeat them.

Three families bypass the `Cache` type and are therefore shaped differently:

| Key | Written by | Shape | Source |
|---|---|---|---|
| `revoked-token|<token ID>` | API server on logout (`server/logout/logout.go`) | Raw `SET` with an empty value and a TTL equal to the token's remaining lifetime. No prefix, no version, no gzip | `util/session/state.go`, `RevokeToken` |
| `access_token_<sub>`, `oidc_token_<sub>_<sid>` | API server after an SSO login | AES-GCM encrypted, through a dedicated `NewRedisCache` with compression `none` and no version suffix. The prefix does apply | `util/oidc/oidc.go`, `SetValueInEncryptedCache`; `server/server.go` builds the client |
| Pub/sub channels `app|managed-resources|<app>|1.8.3` and `new-revoked-token` | Controller, API server | Channels, not keys. No prefix | `redisCache.NotifyUpdated`, `RevokeToken` |

The OIDC values are encrypted with a key derived by scrypt (a deliberately slow key-derivation function) from `server.secretkey` in `argocd-secret` (`util/settings/settings.go`, `GetServerEncryptionKey`; `util/crypto/crypto.go`, `Encrypt`). Their TTLs come from the tokens themselves (the access token's expiry, the remaining session duration); the client's default expiration is `userInfoCacheExpiration` from `oidc.config`. They are the only cache values Argo CD encrypts.

> [!info] The prefix does not cover everything
> `docs/operator-manual/argocd-cmd-params-cm.yaml` says it outright: the session-revocation entries (`revoked-token|<id>` keys and the `new-revoked-token` channel) "are written without the prefix and stay shared". Token IDs are random, so sharing them between instances is harmless, but do not count on the prefix to isolate every byte.

### The value

`redisCache.marshal` encodes the object as JSON, wraps the encoder in a gzip writer when compression is `gzip`, and hands the bytes to the `go-redis/cache` library (v9.0.0), which stores a `[]byte` value unchanged (`_marshal` returns byte slices as they are). So every value in Redis is JSON, optionally gzipped. The manifest cache adds its own integrity field, `cacheEntryHash`, an FNV-64a hash (Fowler–Noll–Vo, a fast non-cryptographic hash) of the entry, which detects corruption but not tampering (see the security section below).

### Time to live

`redisCache.Set` uses the caller's expiration, or the client default when the caller passes 0. The default is `--default-cache-expiration`, 24 hours, read from `ARGOCD_DEFAULT_CACHE_EXPIRATION` (`controller.default.cache.expiration`, `server.default.cache.expiration` and `reposerver.default.cache.expiration` in `argocd-cmd-params-cm`). If that is also 0, `go-redis/cache` falls back to one hour (`Item.ttl`, `defaultTTL`). The practical rule: **every key Argo CD writes has a TTL**, so nothing grows forever and Redis's `volatile-lru` eviction policy (used by the HA install, see below) can evict any of it.

`RenameItem`, used when `manifest-generate-paths` moves a manifest entry to a new commit, calls Redis `RENAME` and ignores its expiration argument (`redisCache.Rename(oldKey, newKey string, _ time.Duration)`). Redis transfers the source key's remaining TTL to the new name, so a moved entry keeps the clock it already had rather than getting a fresh 24 hours. A `RENAME` whose source is gone returns `ERR no such key`, which Argo CD maps to an ordinary cache miss and does not count as a failed request in metrics (`isBenignRedisMiss`).

## Redis as a message bus

Two features use Redis pub/sub (publish/subscribe: a client publishes a message on a named channel and every subscriber receives it), which is why a "cache" outage also breaks live updates.

```mermaid
sequenceDiagram
    participant Ctl as application-controller
    participant R as Redis
    participant API as argocd-server
    participant UI as Browser
    UI->>API: WatchResourceTree(guestbook)
    API->>R: SUBSCRIBE app managed-resources channel for guestbook
    Note over Ctl: reconciliation finishes
    Ctl->>R: SET resources-tree shards (skipped if unchanged in memory)
    Ctl->>R: PUBLISH channel for guestbook
    Ctl->>R: SET managed-resources (skipped if unchanged in memory)
    R-->>API: message
    API->>R: GET resources-tree (and shards)
    API-->>UI: stream ApplicationTree
```

- **Live resource trees.** `SetAppResourcesTree` writes the tree, then calls `NotifyUpdated` on the managed-resources key, which `PUBLISH`es an empty message on a channel named after that key. `WatchResourceTree` in `server/application/application.go` calls `OnAppResourcesTreeChanged`, which `SUBSCRIBE`s to the channel and, on every message, reads the tree and streams it to the browser. The publish happens on every reconciliation, even when the tree did not change.
- **Token revocation.** `RevokeToken` stores `revoked-token|<id>` and publishes the ID on `new-revoked-token`. Every API server replica subscribes (`watchRevokedTokens`) and also re-scans `revoked-token|*` with `SCAN` every 15 seconds (`resyncDuration`), so revocation reaches all replicas quickly and survives missed messages. The check itself (`IsTokenRevoked`) reads only the in-memory set, never Redis, so token validation does not add Redis latency to each request.

Failed login attempts are **not** in Redis: `userStateStorage` keeps them in a process-local map, so each API server replica counts separately, and the `--login-attempts-expiration` flag is marked deprecated and unused in `server/cache/cache.go`.

## The controller's two-level client

The controller wraps its Redis client in a two-level client with a 10-minute in-memory default (`cmd/argocd-application-controller/commands/argocd_application_controller.go`: `cache.Cache.SetClient(cacheutil.NewTwoLevelClient(cache.Cache.GetClient(), 10*time.Minute))`). Its job is to cut Redis traffic, because the controller rewrites every application's tree and diffs on every reconciliation.

- **Set.** `twoLevelClient.Set` gob-encodes the new value (gob is Go's binary serialisation format) and compares it with the in-memory copy (`InMemoryCache.HasSame`). If the bytes are identical, it returns without touching Redis. Otherwise it updates memory and writes to Redis.
- **Get.** Reads memory first and falls back to Redis, then remembers what it read.
- **Tree sharding.** With `ARGOCD_APPLICATION_TREE_SHARD_SIZE` set (default 0, one key per tree; the HA guide suggests 100 as a reasonable value), `ApplicationTree.GetShards` splits a tree into keys of that many nodes. Combined with the two-level client, only shards whose content changed are written. Readers fetch shard 0, read `ShardsCount`, and fetch and merge the rest.
- **Invalidation.** The in-memory copy is dropped only when another controller replica may have written the keys: when an application becomes processable by this replica after a destination or `skip-reconcile` change, and after a shard reassignment (`invalidateAppLocalCache`, `resyncAppsAfterShardChange`, `InvalidateAppLocalState`).

> [!warning] Redis data loss is invisible to the controller
> Nothing in the controller notices that Redis restarted empty. Reading the code at the tag, an application whose freshly computed tree encodes to exactly the same bytes as the controller's in-memory copy is not rewritten (`HasSame` returns true), and the in-memory copy lives for the expiration it was written with (`--app-state-cache-expiration`, 1 hour). Until it expires, or the tree changes, or the controller restarts, the API server finds no tree. Its fallback (`getCachedAppState`) requests a normal refresh, waits for it, reads again and can still miss, returning `error getting cached app resource tree: cache: key is missing`. Trees that contain maps may encode differently on each run (gob writes maps in Go's random iteration order) and so get rewritten anyway, which is why only some applications are affected. Restarting the application controller clears the in-memory copies and is the reliable fix.

The controller's in-memory copy should not be confused with the cluster cache's manifest compression (`resource.manifest.compression` in `argocd-cm`), which compresses live objects held in memory and has nothing to do with Redis.

## Deployment topologies

### Single Redis (default `install.yaml`)

`manifests/base/redis/argocd-redis-deployment.yaml` runs one `redis` container (image `public.ecr.aws/docker/library/redis:8.10.1-alpine` in the rendered `install.yaml`) with:

- `--save ""` and `--appendonly no`: no snapshots and no append-only file, so nothing survives a restart. This is deliberate.
- `--requirepass $(REDIS_PASSWORD)`, with the password from Secret `argocd-redis`, key `auth`.
- An init container, `secret-init`, that runs `argocd admin redis-initial-password`. The command (`cmd/argocd/commands/admin/redis_initial_password.go`) generates a 16-character random password from `crypto/rand` and creates the Secret if it does not exist, tolerating `AlreadyExists`. The `argocd-redis` ServiceAccount holds a Role allowing exactly that: `get` on the `argocd-redis` Secret and `create` on Secrets.
- No `maxmemory` setting, so the Redis default applies (no limit).

The server, repo server and controller read the same Secret into `REDIS_PASSWORD`.

### Redis HA (`manifests/ha/install.yaml`)

The HA manifests render the `redis-ha` Helm chart (version 4.35.10 from `dandydeveloper.github.io/charts`, pinned in `manifests/ha/base/redis-ha/chart/requirements.yaml`) with Argo CD's values:

```mermaid
flowchart LR
    A["server, repo-server, controller"] -->|"argocd-redis-ha-haproxy:6379"| H["HAProxy Deployment, 3 replicas"]
    H -->|"tcp-check: role master and sentinel agreement"| R0["argocd-redis-ha-server-0: redis + sentinel"]
    H --> R1["argocd-redis-ha-server-1: redis + sentinel"]
    H --> R2["argocd-redis-ha-server-2: redis + sentinel"]
    R0 <-.->|"replication and sentinel gossip"| R1
    R1 <-.-> R2
```

- **StatefulSet `argocd-redis-ha-server`**, 3 replicas with a required pod anti-affinity on hostname (so three nodes are mandatory), each pod running Redis on 6379 and Sentinel (Redis's built-in failover monitor) on 26379. Master group name `argocd`, no persistent volume, `save ""`.
- **Deployment `argocd-redis-ha-haproxy`**, 3 replicas, the only thing clients talk to. `argocd-cmd-params-cm` in the HA install sets `redis.server: argocd-redis-ha-haproxy:6379`. HAProxy health-checks every Redis with `AUTH`, `PING` and `info replication`, expecting `role:master`, and routes to a server only if at least two Sentinels also name it master (`nbsrv(check_if_redis_is_master_N) ge 2`). Client and server timeouts are 6 minutes and the tunnel timeout is 1 hour. It exposes Prometheus metrics on 9101 and `/healthz` on 8888.
- **Redis configuration** (`argocd-redis-ha-configmap`, `redis.conf`): `rename-command FLUSHDB ""` and `rename-command FLUSHALL ""` (both commands are disabled), `maxmemory 0`, `maxmemory-policy volatile-lru`, `min-replicas-to-write 1`, `min-replicas-max-lag 5`.
- **Sentinel configuration**: `down-after-milliseconds 10000`, `failover-timeout 180000`.
- The `secret-init` init container moves to the HAProxy Deployment. NetworkPolicies `argocd-redis-ha-proxy-network-policy` (6379 and 26379 only from the three Argo CD clients, 9101 from anywhere) and `argocd-redis-ha-server-network-policy` (only HAProxy and other Redis pods) replace the single-Redis policy.

`docs/operator-manual/high_availability.md` notes that `argocd-redis` "is pre-configured with the understanding of only three total redis servers/sentinels" and that IPv6-only clusters are not supported. Do not scale the StatefulSet.

> [!tip] Clients do not speak Sentinel in the shipped HA install
> The Argo CD client code can talk to Sentinel directly (`--sentinel` / `REDIS_SENTINEL_HOSTS` and `--sentinelmaster` / `REDIS_SENTINEL_MASTER`, built with `redis.NewFailoverClient` in `buildFailoverRedisClient`), but the shipped HA manifests leave those empty and use HAProxy. If you switch to direct Sentinel, note that the code's default master name is `master` while the shipped chart names the group `argocd`.

### External Redis

Point `redis.server` (or `redis.sentinel.hosts` and `redis.sentinel.master`) at your own Redis and remove the bundled one, as `docs/faq.md` describes. Constraints from the code:

- The client is either a single-endpoint `redis.NewClient` or a Sentinel `redis.NewFailoverClient` (`util/cache/cache.go`). There is no Redis Cluster client, so a sharded Redis Cluster endpoint is not supported by the code at this tag.
- Argo CD needs `GET`, `SET` (including `SET NX` for the refs lock), `DEL`, `RENAME`, `PUBLISH`, `SUBSCRIBE` and `SCAN`. A managed service that disables pub/sub or `SCAN` breaks live trees or token revocation.
- `--redisdb` / `REDISDB` (`redis.db`) selects a logical database.

## Authentication, TLS and credentials

Credentials are loaded by `loadRedisCreds` in `util/cache/cache.go`:

1. If `REDIS_CREDS_DIR_PATH` is set, read the files `auth`, `auth_username`, `sentinel_auth` and `sentinel_username` from that directory. Missing files mean empty values; an unreadable file is an error. Environment variables are then ignored.
2. Otherwise read `REDIS_PASSWORD`, `REDIS_USERNAME` (for Redis ACL users), `REDIS_SENTINEL_PASSWORD` and `REDIS_SENTINEL_USERNAME`. A component-prefixed variant (for example `REPO_SERVER_REDIS_PASSWORD` in the API server, whose second cache uses the flag prefix `repo-server-`) overrides the plain one.

TLS is off by default ("Communication with Redis is performed over plain HTTP by default", `docs/operator-manual/security.md`; the protocol is in fact the plain Redis protocol, not HTTP). The flags, which have no `argocd-cmd-params-cm` keys and must be added as container arguments, are `--redis-use-tls`, `--redis-ca-certificate` (otherwise the system trust store), `--redis-client-certificate` and `--redis-client-key` (mutual TLS), and `--redis-insecure-skip-tls-verify`. They must be set on all three components.

> [!info] The API server has two Redis clients
> `argocd-server` builds its own cache and a second repo-server-shaped cache for the webhook handler (`reposervercache.AddCacheFlagsToCmd(command, cacheutil.Options{FlagPrefix: "repo-server-"})`). Its `--repo-server-redis*` flags take effect only when passed explicitly on the command line (`getFlagVal` checks `cmd.Flags().Changed`); otherwise the unprefixed values are used, so by default both clients reach the same Redis with the same settings.

The DNS reconnect hook (`util/cache/redis_hook.go`, `argoRedisHooks.ProcessHook`) rebuilds the client in place when a command fails with a DNS error and logs `Reconnect to redis because error: "<err>"`. `REDIS_RETRY_COUNT` (default 3) sets go-redis's `MaxRetries`.

## Security: a cache you must trust

Losing Redis costs performance. Letting someone **write** to Redis costs the cluster. The repo server returns a cached manifest entry if its `cacheEntryHash` matches, and that hash is a keyless FNV-64a, so anyone who can write a key can also compute a valid hash. The controller then applies whatever manifests the entry contains, with its cluster-wide privileges.

This is exactly GHSA-9766-5277-j5hr (CVE-2024-31989, critical, published 2024-05-21, "Use of Risky or Missing Cryptographic Algorithms in Redis Cache"). Its summary: "By default, the Redis database server is not password-protected. Consequently, an attacker with access to the Redis server can gain read/write access to the data in Redis. The attacker can also modify the "mfst" (manifest) key to cause ArgoCD to execute any deployment". The reporters reached Redis from an unprivileged pod because their cluster's network plugin did not enforce the shipped NetworkPolicy. The patched releases (2.11.1, 2.10.10, 2.9.15, 2.8.19) added the Redis password; the cache entries are still not signed at v3.6.3 (`reposerver/cache/cache.go`, `generateCacheEntryHash`, whose comment says the hash is "only for detecting data corruption"). The advisory also notes that editing `app|resources-tree` makes the UI show arbitrary resources.

The controls, in order of importance:

| Control | Shipped default | Why |
|---|---|---|
| NetworkPolicy on 6379 (and 26379 in HA) | Present, but only effective if the CNI enforces it | The primary barrier |
| Redis password (`argocd-redis` Secret) | Generated on first start | Stops any pod that can reach the port but lacks the Secret |
| Restrict who can read `argocd-redis` and exec into Argo CD pods | Your RBAC | Either gives Redis write access |
| TLS to Redis | Off | Protects the password and manifests in transit, required for external Redis over untrusted networks |
| Dedicated Redis per instance | Yes, unless you share | A shared Redis makes every instance's cache writable by every other instance's components |

Threat modelling of the control plane, including Redis, continues in [[04 - Threat Model - Argo CD Control Plane]].

## Example

An illustrative configuration that moves an installation to an external, TLS-protected, password-protected Redis shared by two Argo CD instances, with per-instance key prefixes. It is a Kustomize overlay on top of the stock `install.yaml`, in two files.

`kustomization.yaml`:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: argocd
resources:
  - https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.3/manifests/install.yaml
patches:
  # 1. Point the three Redis clients at the external Redis and set this instance's key prefix
  - path: argocd-cmd-params-cm.yaml
  # 2. Remove the bundled Redis (docs/faq.md, "How to turn off Redis auth if users really want to?", step 3)
  - patch: |-
      $patch: delete
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: argocd-redis
  # 3. Turn on TLS. These flags have no argocd-cmd-params-cm keys, so they are added as arguments.
  - target:
      kind: Deployment
      name: argocd-server
    patch: |-
      - op: add
        path: /spec/template/spec/containers/0/args/-
        value: --redis-use-tls
      - op: add
        path: /spec/template/spec/containers/0/args/-
        value: --redis-ca-certificate=/app/config/redis-tls/ca.crt
      - op: add
        path: /spec/template/spec/volumes/-
        value: {name: redis-tls, secret: {secretName: argocd-redis-tls}}
      - op: add
        path: /spec/template/spec/containers/0/volumeMounts/-
        value: {name: redis-tls, mountPath: /app/config/redis-tls, readOnly: true}
  # Repeat the same four operations for Deployment argocd-repo-server and StatefulSet argocd-application-controller.
```

`argocd-cmd-params-cm.yaml` (a strategic merge patch onto the ConfigMap that `install.yaml` already ships):

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
data:
  redis.server: "redis.example.com:6380"
  redis.compression: "gzip"
  # Isolates this instance's cache keys from the other instance sharing the Redis.
  # Revoked-token keys and pub/sub channels are not prefixed.
  redis.key.prefix: "argocd-prod:"
```

The password goes into Secret `argocd-redis`, key `auth`, which all three components already read into `REDIS_PASSWORD`. Create it out of band (or from an external secret store), not from Git; the bundled init container that used to create it is gone with the Deployment:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: argocd-redis
  namespace: argocd
type: Opaque
stringData:
  auth: "replace-with-the-managed-redis-password"
```

To split large resource trees into keys of 100 nodes, add the environment variable `ARGOCD_APPLICATION_TREE_SHARD_SIZE=100` to the controller; it has no ConfigMap key.

> [!info] Built from
> `util/cache/cache.go` (`AddCacheFlagsToCmd`, `loadRedisCreds`), `util/cache/redis.go` (`envRedisKeyPrefix`), `docs/operator-manual/argocd-cmd-params-cm.yaml` (`redis.*` keys), `docs/faq.md` (removing the bundled Redis and supplying credentials), `docs/operator-manual/server-commands/argocd-server.md` (TLS flags) and the base manifests at v3.6.3, which read `REDIS_PASSWORD` from Secret `argocd-redis` key `auth`. In a real setup, keep the password out of Git (see [[05 - Secrets in GitOps]]) and also set `installationID` in `argocd-cm` so manifest keys differ per instance even without a prefix.

## Under the hood

The life of a cached value, in the order the code runs:

1. **Flags.** Each of the three components calls a layer-specific `AddCacheFlagsToCmd`: `reposerver/cache` (repo, revision and lock expirations), `util/cache/appstate` (`--app-state-cache-expiration`, default 1h; the `ARGOCD_APP_STATE_CACHE_EXPIRATION` environment value is capped at 10h by `ParseDurationFromEnv`), or `server/cache` (connection status 1h, OIDC 3m, plus appstate). Each wraps `util/cache.AddCacheFlagsToCmd`, which defines `--redis` (`REDIS_SERVER`), `--redisdb`, `--sentinel`, `--sentinelmaster`, `--default-cache-expiration`, the TLS flags and `--redis-compress` (`REDIS_COMPRESSION`, default `gzip`).
2. **Client construction.** The returned factory builds a `tls.Config` if `--redis-use-tls`, loads credentials (`loadRedisCreds`), parses compression (`CompressionTypeFromString`, accepting only `gzip` and `none`), then builds a failover client if any Sentinel address is set, else a single client for `--redis` or `common.DefaultRedisAddr` (`argocd-redis:6379`). Both get the DNS-reconnect hook. `OnClientCreated` hands the raw `*redis.Client` back to the command so it can attach metrics.
3. **Wrapping.** `NewRedisCache` creates `redisCache` with the prefix and compression, `NewCache` wraps it in `Cache`. The controller additionally wraps the client in `NewTwoLevelClient`.
4. **Metrics.** `cacheutil.CollectMetrics(redisClient, ...)` adds a `redisHook` whose `ProcessHook` times every command and increments the request counter, skipping the connection-setup commands `hello` and `client` and treating `redis.Nil` and `ERR no such key` as non-failures. The API server passes the user-state lock so the hook is added safely before `userStateStorage.Init`.
5. **Write.** A typed setter (for example `SetAppManagedResources`, which sorts the diffs by full name first for a stable encoding) calls `Cache.SetItem`, which appends `|1.8.3`, and either deletes the key (nil values are deletions) or calls `client.Set`. `redisCache.Set` picks the TTL, marshals to JSON and gzip, and calls `go-redis/cache` `Set`, which issues `SET` or `SET NX`.
6. **Read.** `Cache.GetItem` builds the same full key and calls `client.Get`; `redisCache.Get` maps the library's miss to `cacheutil.ErrCacheMiss`, then gunzips and decodes. The manifest cache layers its hash check on top (`GetManifests`).
7. **Notify.** For trees, `NotifyUpdated` publishes on the unprefixed full key, and API server watchers re-read.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| UI or `argocd app resources` shows `error getting cached app resource tree: cache: key is missing` for some apps after Redis restarted | Controller's in-memory copy still matches the recomputed tree, so it skips the Redis write (see the warning above) | Restart the application controller StatefulSet, or wait up to `--app-state-cache-expiration` |
| `argocd app resources --core` (or the API server's stdout) prints "Cache Key is missing. Ensure that the Redis compression setting on the Application controller and CLI is same. See --redis-compress." | In core mode the CLI runs the API server in-process and reads Redis itself; its `--redis-compress` (env `REDIS_COMPRESSION`, default `gzip`) differs from `redis.compression`, so it looks for keys with or without `.gz`. The same message appears on any genuine miss | Make them match; otherwise see the previous row |
| Two Argo CD instances sharing a Redis show each other's resource trees, or repo-server cache hits seem wrong | Same app names, no `redis.key.prefix`, no `installationID` | Set a distinct prefix per instance (and `installationID`) or use separate Redis instances |
| All components log `NOAUTH Authentication required` or `WRONGPASS` | `argocd-redis` Secret changed or recreated after Redis started, or `REDIS_PASSWORD` removed from one component | Restart Redis and all three clients so they read the same Secret |
| Massive regeneration and Git traffic right after an upgrade | `CacheVersion` changed, or Redis replaced, so every key is cold | Expected. Scale repo servers temporarily; see [[05 - Manifest Generation at Scale]] |
| HA Redis pods stuck `Pending` | Required anti-affinity needs three schedulable nodes | Provide three nodes or use the non-HA Redis |
| `redis-cli FLUSHALL` fails with `unknown command` in HA | The HA `redis.conf` renames `FLUSHDB` and `FLUSHALL` to empty | Delete keys by pattern, or restart the StatefulSet (no persistence) |
| UI tree stops updating live, but a page reload shows fresh data | Pub/sub broken: managed Redis without pub/sub, or a proxy that drops idle connections | Use a Redis that supports `SUBSCRIBE`; keep proxy idle timeouts above the client's |
| Revoked token still works on one API server replica for a few seconds | Replica missed the pub/sub message | The 15-second `SCAN` resync closes the gap; persistent failures appear as `Failed to resync revoked tokens. retrying again in 1 minute` |
| Redis memory keeps growing in a busy instance | Many large trees and manifest entries with 1h to 24h TTLs, no `maxmemory` in the non-HA install | Lower `reposerver.repo.cache.expiration`, enable tree sharding, set `maxmemory` with a `volatile-*` policy |
| Strange cache errors after enabling `--redis-use-tls` on only some components | Mixed TLS settings: the others cannot connect | Set the TLS flags on server, repo server and controller together |

## Debugging

- **Which Redis is each component using?** Check the env from `argocd-cmd-params-cm`: `kubectl -n argocd get cm argocd-cmd-params-cm -o jsonpath='{.data.redis\.server}'`. With no value the code default `argocd-redis:6379` applies; the HA install sets `argocd-redis-ha-haproxy:6379`.
- **Credential source.** On startup each client logs either `Loading Redis credentials from environment variables` or `Loading Redis credentials from mounted directory: <path>`, plus `Redis credential file <path> not found; using empty value for Redis credential <name>` for missing optional files.
- **Look at keys.** In the non-HA install, from inside the Redis container (the password is already in its environment): `kubectl -n argocd exec deploy/argocd-redis -- sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli --scan --pattern "app|resources-tree|*" | head'`. Expect names ending in `|1.8.3.gz`. Use `--scan`, never `KEYS`, on a busy instance. In HA, connect through `argocd-redis-ha-haproxy` so you reach the master.
- **Inspect a value.** Values are gzipped JSON: `redis-cli --raw GET '<key>' | gunzip | head -c 2000`.
- **Metrics.** All three components export `argocd_redis_request_total{initiator,command,failed}` (the controller adds `hostname`). The duration histogram is `argocd_redis_request_duration` on the controller (port 8082) and API server (8083) but `argocd_redis_request_duration_seconds` on the repo server (8084), with different buckets (`controller/metrics/metrics.go`, `server/metrics/metrics.go`, `reposerver/metrics/metrics.go`). A rising `failed="true"` rate is a real error; misses are not counted as failures. HAProxy exports its own metrics on 9101. See [[03 - Argo CD Metrics and Alerting]].
- **Reconnects.** `Reconnect to redis because error:` in any component's log means DNS resolution of the Redis address failed and the client was rebuilt.
- **Manifest cache problems** (hash mismatch, cached errors) are covered in [[04 - The Repo Server]].
- **Cluster info.** `argocd admin cluster stats` reads `cluster|info|*` through a port-forward to the HAProxy or Redis pod (`--port-forward-redis`, default `true`) using the `argocd-redis` Secret, so it needs kube access to the namespace and a matching `--redis-compress`.

## When to use which Redis setup

| Situation | Choose | Not |
|---|---|---|
| Single cluster, a few hundred apps, short outages acceptable | Bundled single Redis | HA Redis on a two-node cluster (it will not schedule) |
| Production control plane that must survive a node loss | HA manifests (Sentinel + HAProxy) with at least three nodes | Scaling the single Redis Deployment (replicas would not share data) |
| Platform standard is a managed Redis with TLS | External Redis, `redis.server`, TLS flags on all three components, a non-Cluster endpoint | Redis Cluster mode (no client support) |
| Several Argo CD instances, cost pressure | Shared Redis with distinct `redis.key.prefix` and `installationID` per instance | Sharing without prefixes |
| Several instances with different trust levels (tenants) | One Redis per instance | Any sharing: every instance could poison the other's manifest cache |
| Need to clear the cache | Restart Redis, then restart the controller | `FLUSHALL` in HA (disabled) or flushing without restarting the controller |

## Sources

- `argo-cd` `util/cache/cache.go`: `AddCacheFlagsToCmd`, `loadRedisCreds`, `buildRedisClient`, `buildFailoverRedisClient`, `Cache.generateFullKey`, `SetItem`, `GetItem`, `RenameItem`, at v3.6.3
- `argo-cd` `util/cache/redis.go`: `NewRedisCache`, `redisCache.getKey`, `marshal`, `Set`, `Rename`, `OnUpdated`, `NotifyUpdated`, `redisHook`, `CollectMetrics`, at v3.6.3
- `argo-cd` `util/cache/redis_hook.go`, `argoRedisHooks.ProcessHook`; `util/cache/client.go`; `util/cache/twolevelclient.go`; `util/cache/inmemory.go`, at v3.6.3
- `argo-cd` `util/cache/appstate/cache.go`: key functions, `SetAppResourcesTree`, `InvalidateAppLocalState`, `clusterInfoCacheExpiration`, `treeShardSize`, at v3.6.3
- `argo-cd` `server/cache/cache.go`; `reposerver/cache/cache.go`; `util/session/state.go`; `util/oidc/oidc.go` (`SetValueInEncryptedCache`, cache key formats); `util/crypto/crypto.go`, at v3.6.3
- `argo-cd` `server/application/application.go`: `getCachedAppState`, `getAppResources`, `WatchResourceTree`; `server/server.go` (OIDC client cache, `CollectMetrics`), at v3.6.3
- `argo-cd` `controller/appcontroller.go`: `invalidateAppLocalCache`, `resyncAppsAfterShardChange`, `applicationEventHandlerFuncs`, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `cmd/argocd/commands/admin/redis_initial_password.go`, `cmd/argocd/commands/admin/cluster.go`, at v3.6.3
- `argo-cd` `common/common.go`: `CacheVersion`, `DefaultRedisAddr`, `RedisInitialCredentials`, at v3.6.3
- `argo-cd` `controller/metrics/metrics.go`, `server/metrics/metrics.go`, `reposerver/metrics/metrics.go`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationTree.GetShards`, at v3.6.3
- `argo-cd` `manifests/base/redis/*`, `manifests/install.yaml`, `manifests/ha/install.yaml`, `manifests/ha/base/redis-ha/` (chart values, requirements, NetworkPolicies, overlays), at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/security.md`, `docs/operator-manual/metrics.md`, `docs/faq.md`, at v3.6.3
- `go-redis/cache` v9.0.0, `cache.go`: `_marshal`, `Item.ttl`, `set` (cloned at tag v9.0.0)
- Redis documentation, `EXPIRE` command, TTL transfer on `RENAME`: https://github.com/redis/docs/blob/main/content/commands/expire.md (read 2026-11-30)
- GitHub security advisory GHSA-9766-5277-j5hr (CVE-2024-31989): https://github.com/argoproj/argo-cd/security/advisories/GHSA-9766-5277-j5hr (read 2026-11-30)

## Key takeaways

- Argo CD has five caches: Redis, the controller's in-memory copy of what it writes, the controller's cluster cache, the repo server's clones, and the API server's informers and token set. Only the first is shared.
- Only the API server, repo server and controller use Redis. Keys look like `<prefix><family>|...|1.8.3.gz`; values are gzipped JSON; every key has a TTL.
- The repo server owns the manifest and Git keys (24h and 3m), the controller owns trees, diffs and cluster info (1h and 10m), the API server owns connection state, revoked tokens and encrypted OIDC tokens.
- Redis is also a message bus: tree updates and token revocations travel over pub/sub, so a Redis without `SUBSCRIBE` breaks live views.
- The controller skips Redis writes that match its in-memory copy, which saves traffic but means a wiped Redis can leave trees missing until the controller restarts.
- The shipped topologies are a single unpersisted Redis, or three Redis+Sentinel pods behind HAProxy. External Redis works if it is not Redis Cluster and supports pub/sub and `SCAN`.
- Redis is disposable for availability and critical for security: write access to `mfst` keys means arbitrary deployments (GHSA-9766-5277-j5hr). NetworkPolicy, the password and RBAC on the `argocd-redis` Secret are the controls.

## Common misconceptions

- **"Redis stores application state."** Application status lives on the Application object. Redis holds derived data that can be recomputed.
- **"Flushing Redis is a clean reset."** The controller's in-memory copy survives a flush and can keep some trees out of Redis for up to an hour. Restart the controller too.
- **"The redis key prefix isolates instances completely."** Revoked-token keys and pub/sub channels are not prefixed.
- **"Because it is only a cache, Redis does not need protecting."** Cached manifests are applied as they are. A writable Redis is a cluster takeover.
- **"The cache entry hash protects manifests."** It is a keyless FNV hash for detecting corruption, not tampering.
- **"HA Redis means Argo CD connects to Sentinel."** In the shipped HA install, clients connect to HAProxy, which uses Sentinel to choose the master.
- **"Login attempt limits are shared through Redis."** They are kept per API server replica in memory.

## Self-check questions

1. Name the three components that use Redis and one key family each owns.
2. A colleague sets `redis.compression: none` on the controller only. What exactly happens when the API server reads a resource tree, and why is it a miss rather than a decode error?
3. Why does the HA install route clients through HAProxy, and what two conditions must hold before HAProxy sends traffic to a Redis pod?
4. After a Redis restart, half of the applications show their tree and half show `cache: key is missing`, even after a refresh. Explain the mechanism and the fix.
5. What does an attacker who can write to Redis, but not to Git or Kubernetes, gain? What would stop them?
6. Two Argo CD instances share a Redis with distinct `redis.key.prefix` values. Which Redis data is still shared, and is that a problem?
7. A manifest entry is moved to a new commit by `manifest-generate-paths` 23 hours after it was written. How long will it stay in Redis?

> [!success]- Answers
> 1. The repo server (`mfst|...`, `git-refs|...`), the application controller (`app|resources-tree|...`, `app|managed-resources|...`, `cluster|info|...`) and the API server (`repo|...|connection-state`, `revoked-token|...`, OIDC token keys). The ApplicationSet controller, notifications controller and commit server do not use Redis.
> 2. The controller writes keys without the `.gz` suffix, the API server (default `gzip`) looks for keys with `.gz`. The names differ, so `GET` returns nothing and the result is `ErrCacheMiss`. `getCachedAppState` then triggers a refresh, reads again, misses again and returns the error. No decoding is attempted because no value is found.
> 3. Clients use one plain Redis address and do not need Sentinel support in their configuration. HAProxy sends traffic to a server only if its own health check sees `role:master` on that server (after `AUTH` and `PING`) and at least two Sentinels name that server as master (`nbsrv(check_if_redis_is_master_N) ge 2`).
> 4. The controller's two-level client compares each new value with its in-memory copy and skips the Redis write when the gob encoding is identical. Applications whose trees encode identically are never rewritten to the empty Redis until the in-memory entry expires (the 1h app-state expiration) or the tree changes. Trees whose encoding varies (for example because of maps) are rewritten and appear. Restarting the application controller clears the in-memory copies.
> 5. They can replace a `mfst|...` entry with arbitrary manifests and a recomputed FNV hash. The repo server returns it as a cache hit and the controller applies it with its privileges. They can also falsify the UI tree. Controls: an enforced NetworkPolicy on 6379, the Redis password, tight RBAC on the `argocd-redis` Secret and on `pods/exec` in the Argo CD namespace, and not sharing Redis with less-trusted instances.
> 6. The `revoked-token|<id>` keys, the `new-revoked-token` channel and the tree-update channels. Token IDs are random, so a shared revocation entry has no practical effect. A shared tree channel with the same app name only causes a spurious re-read of the instance's own prefixed tree. Neither is harmful, but the instances can still write each other's keys, so it is not a security boundary.
> 7. About one more hour. `RENAME` ignores the expiration argument and Redis transfers the source key's remaining TTL (24h minus 23h) to the new key.

## Exercises

1. Read `util/cache/redis.go` and `util/cache/cache.go` and write down the full Redis key, including suffixes, for the resource tree of application `guestbook` in namespace `team-a` (not the control-plane namespace) with compression on and prefix `prod:`. Then write the pub/sub channel name the API server subscribes to for it.
2. Read the `haproxy.cfg` in `manifests/ha/install.yaml` and draw what HAProxy does during a Sentinel failover, step by step, including the window in which no backend is eligible.
3. Design the sizing for Redis in an instance with 3,000 applications whose average resource tree is 200 KB uncompressed. Which keys dominate, which TTLs bound them, what changes with `ARGOCD_APPLICATION_TREE_SHARD_SIZE=100`, and what `maxmemory` and eviction policy would you choose?
4. On your own cluster, if you have one, list keys with `redis-cli --scan` and count them by family. Compare the counts with the number of applications, repositories and clusters.

## What changed in your mental model?

Before: Redis is "the Argo CD cache", a single box you can wipe at will. After: Redis is one of five caching layers, shared by exactly three components, with key families that each have an owner and a TTL. It doubles as a message bus for live trees and token revocation. Wiping it is safe for correctness but interacts with the controller's in-memory copy. And it is a security-critical component: whoever can write to it can make Argo CD deploy anything.

## Can you explain this to a teammate?

Your teammate wants to point three Argo CD instances (dev, staging, prod) at one managed Redis to save money. In two minutes, explain what must be configured for it to work (prefixes, `installationID`, TLS, a non-Cluster endpoint with pub/sub), what is still shared, and why you would refuse to share it between prod and the instance developers administer.

## Red-team this design

> A platform team runs Argo CD on a managed Kubernetes service whose default CNI does not enforce NetworkPolicy. To simplify, they replaced the bundled Redis with a shared Redis used by Argo CD and by several application teams' services, removed `REDIS_PASSWORD` "because Redis is only a cache", and set no key prefix. Redis runs in Cluster mode for scale. When the UI acts up, the runbook says "run FLUSHALL".

What can go wrong?

> [!success]- Discussion
> - **No enforced NetworkPolicy and no password:** any pod in the cluster can connect to Redis, rewrite a `mfst|...` entry with a valid FNV hash, and have the controller deploy it with cluster-wide privileges. This is GHSA-9766-5277-j5hr.
> - **Shared with application services:** application teams, and anyone who compromises one of their services, have the same write access. Even without malice, their keys share memory and eviction with Argo CD's.
> - **No prefix:** acceptable only if nothing else in the same logical database uses colliding names; with other services it is fragile. Combined with sharing, it is unsafe.
> - **Redis Cluster mode:** the Argo CD client at this tag builds only a single-endpoint or Sentinel client, so a Cluster endpoint will fail with redirection errors for keys on other shards.
> - **`FLUSHALL` as the fix:** it wipes the other services' data too, and it does not clear the controller's in-memory copies, so some trees stay missing. The correct reset is restarting Redis (Argo CD's, not a shared one) and then the controller.
> - **Better design:** a dedicated Redis per Argo CD instance, password and TLS on, NetworkPolicy enforced (or a CNI that enforces it), RBAC that limits who can read `argocd-redis` and exec into Argo CD pods, and the HA topology or a non-Cluster managed Redis with Sentinel for availability.

## Common interview and system-design question

*"Argo CD says Redis is disposable. Is it, and how would you run it?"* A strong answer separates availability from integrity. For availability it is disposable: all configuration lives in Kubernetes objects, Redis runs without persistence, and every key has a TTL, so a loss costs regeneration time, empty UI views and SSO re-logins. For integrity it is not: the repo server trusts cached manifests protected only by a keyless hash, so write access to Redis is equivalent to deploy access. The candidate then names the topology choice (single, Sentinel behind HAProxy, external non-Cluster), the controls (enforced NetworkPolicy, password, TLS, RBAC on the Secret, no sharing across trust levels), the key observability signals (`argocd_redis_request_total{failed="true"}`, reconnect logs, HAProxy metrics), and the operational gotcha that the controller's in-memory copy means "restart the controller after wiping Redis".

## What to build next

Do exercise 3 and keep the sizing sheet next to your Redis dashboards. Then read [[08 - The Commit Server]], the one Argo CD component that writes to Git instead of reading from it, and [[06 - Argo CD High Availability]] for how Redis HA fits into the rest of an HA control plane.

**Next:** [[08 - The Commit Server]]
