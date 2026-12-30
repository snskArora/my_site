#kubernetes #security

# Secrets Management and Encryption at Rest

> [!abstract] What you will learn
> - Everyone who can read a Secret: through the API, from etcd and its backups, on the node, in the pod and in Git, and which control stops which reader.
> - How the API server encrypts objects before it writes them to etcd, and the exact bytes that each provider stores.
> - How to turn encryption on, rotate a key and turn encryption off without a moment in which some API server cannot read some object.
> - How KMS v2 works: the key hierarchy, the seed, the derived keys, the Status loop, and what stops working when the key service is down.
> - Why KMS v2 is fast and v1 is not, with the arithmetic.
> - What External Secrets Operator, the Secrets Store CSI Driver, Sealed Secrets, SOPS and the three Vault integrations do, and what each one leaves exposed.
> - How a changed password reaches a running process, how long that takes, and how to rotate without an outage.
> - Where Secrets leak in practice.

## Summary

A Secret object is ordinary API data with a special type name. By default it sits unencrypted in etcd, the cluster's database, and anyone with the right API permission gets it in full. The object, its types and its way into a container are explained in [[09 - ConfigMaps, Secrets and the Downward API]]. This file is about protecting the data.

There are two separate problems, and most confusion comes from mixing them:

1. **Protecting the stored copy.** *Encryption at rest* means that the API server encrypts an object before it writes it to etcd and decrypts it after reading. It protects against someone who gets the database files, a disk or a backup. It does nothing against someone who asks the API, because the API server decrypts for every authorized caller.
2. **Deciding where the original lives.** The original can be in the cluster only, encrypted in Git, or in an external secret store. Tools such as Sealed Secrets, SOPS, External Secrets Operator (ESO) and the Secrets Store CSI Driver solve this. Most of them end by creating an ordinary Secret, so the first problem remains.

The most important facts:

- **The first provider in the configuration encrypts. All listed providers can decrypt.** Every safe rotation follows from this rule and one more: a key must be readable everywhere before it is used for writing anywhere.
- **Changing the configuration does not touch stored data.** Objects keep their old form until something writes them again.
- **A key in a file on the control plane host protects backups, not the host.** A Key Management Service (KMS) keeps the main key outside the cluster.
- **KMS v2 calls the key service once per API server start and once per key change, not once per object.** That is why it can encrypt every Secret without slowing the API down.
- **No tool hides a value from the pod that uses it, from the node that runs the pod, or from someone who may create pods in that namespace.**

This file describes Kubernetes v1.38.0. Versions of other tools are stated in their sections.

## Who can read a Secret

Follow one value from its origin to the process that uses it. At each place, somebody can read it.

```mermaid
flowchart LR
  G["Git or external store"] --> A["API server, value in memory"]
  A --> E[("etcd, disks, backups")]
  A --> K["kubelet, value in memory"]
  K --> T["Files in tmpfs on the node"]
  K --> V["Environment of the container"]
  T --> P["Process in the pod"]
  V --> P
```

| Place | Who can read there | What limits them |
|---|---|---|
| **API** | Every subject with `get`, `list` or `watch` on `secrets`. `list` returns full objects, not names | RBAC (role-based access control), one namespace per level of trust ([[03 - Authorization and RBAC]]) |
| **API, indirectly** | Everyone who can create a pod in the namespace, or anything that creates pods. Documented: such a user can read any Secret of that namespace | Namespace design. Admission can restrict which Secrets a pod may use ([[05 - Admission Control, Webhooks and CEL Policies]]) |
| **etcd and its backups** | Whoever has a client certificate for etcd, its data directory, a disk image or a snapshot file | Encryption at rest, network isolation, file permissions ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]) |
| **Control plane host** | root on that host: API server memory, configuration files, etcd certificates | Host hardening ([[12 - Cluster Hardening and Benchmarks]]). A KMS keeps the main key elsewhere |
| **Node** | root on the node: files and process environments of all pods there, and the kubelet's credentials | Node isolation. The Node authorizer limits the kubelet to Secrets of pods bound to its node |
| **Pod** | Every process in the container that receives the value, and anyone who may `exec` into it | Mount only where needed, no shell, short-lived values |
| **Git, CI, laptops** | Everyone with access to the repository, its history and its clones | Do not store plain values. Encrypt them, or store only references |

The default `edit` role reads and writes Secrets, and the default `view` role does not. How these rows combine into attack paths is in [[01 - The Kubernetes Threat Model and Attack Paths]].

Encryption at rest closes exactly one row of this table. Keep that in mind when somebody says "our Secrets are encrypted".

## Encryption at rest: where it happens

The API server is the only Kubernetes component that talks to etcd. Encryption happens inside it, in the storage layer, for one object at a time:

1. A write request passes authentication, authorization, admission and validation.
2. The storage layer encodes the object, for built-in types as protobuf (a compact binary format).
3. If compression of stored data is configured, it runs now. The feature is alpha in v1.38, off, and skips Secrets unless you name them. Leave it so. The documentation explains that a compressed size reveals something about the content even under encryption.
4. A **transformer** encrypts the whole encoded object and puts a readable prefix in front.
5. The result is written to etcd under the object's key, for example `/registry/secrets/shop/db`.

On a read, the prefix selects the transformer and the steps run backwards.

What follows from this position:

- **The whole object is encrypted**, not only `data`. Labels, annotations and `managedFields` are inside.
- **The etcd key is not encrypted.** Somebody with a backup still sees the namespace and the name of every Secret, and the size of its value.
- **The API server holds plain values in memory.** Its watch cache contains decrypted objects ([[03 - Storage, Resource Versions and the Watch Cache]]).
- **The connection to etcd is a different matter.** TLS (Transport Layer Security) protects it.
- **Nothing in the API tells you whether an object is encrypted.** You check in etcd or with metrics.

You can encrypt any resource that this API server stores, including custom resources. An aggregated API server has its own storage and needs its own configuration.

## The EncryptionConfiguration file

Encryption is configured with a file, not with an API object. The API server flag `--encryption-provider-config` names it. Without the flag nothing is encrypted.

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - secretbox:
          keys:
            - name: key-2026-12
              secret: <base64 of 32 random bytes>
      - identity: {}
```

- **`resources[].resources`** lists resource names: `secrets` for the core group, `<resource>.<group>` for others.
- **`resources[].providers`** is an ordered list. Each item has exactly one provider.
- **`identity`** means "no encryption". Here it is the last item, so that objects written before the change can still be read.

### Order is meaning

The rules, for one resource:

- **Write:** the first provider and, in it, the first key. Nothing else.
- **Read:** the API server compares the stored prefix with each provider in order. If a matching provider fails to decrypt, it tries the next match. If nothing works, the read fails.
- **Stale:** if a value was read with anything other than the first provider and the first key, it is marked *stale*. Then the next update writes it again, even if the update changes nothing.

The last rule is what makes migration possible. Normally the API server skips the etcd write when an update leaves the object as it was. For a stale object it does not skip (derived from `updateOnce` in `staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`). So "read every Secret and write it back unchanged" re-encrypts all of them and nothing else.

> [!danger] `identity` in first place switches encryption off
> With `identity` first, every write is stored in plain form, and every no-op update decrypts one more object for good. The configuration still looks as if encryption were set up. Check the order, not the presence of a provider.

### Several entries and wildcards

`*.<group>` matches all resources of a group, `*.` all of the core group, and `*.*` everything, including custom resources that are added later. For a resource the API server uses the exact name first, then the group wildcard, then `*.*`.

- To exempt a resource, put an entry with `identity` for it **before** the wildcard entry.
- An entry that an earlier wildcard already covers is an error, and the API server does not start: ``resource "secrets" is masked by earlier rule "*."``.
- Overlaps inside one list are rejected too. So is a bare `*`, capital letters, and the group `events.k8s.io` (write `events`).

Should you encrypt more than Secrets? *Rule of thumb:* start with `secrets` and those custom resources that carry credentials. ConfigMaps are a reasonable addition, because people put passwords there. `*.*` also encrypts Events and Leases, which are written all the time. That costs CPU, and with `aesgcm` it uses up the key quickly (see the arithmetic below). To test, compare API server CPU and write latency before and after in a test cluster.

### Loading and hot reload

By default the file is read once, at start. A wrong file stops the start. With `--encryption-provider-config-automatic-reload=true` the API server watches it (derived from `staging/src/k8s.io/apiserver/pkg/server/options/encryptionconfig/controller/controller.go`):

1. Every minute it computes the SHA-256 hash of the file. If the hash is the same, it stops here.
2. It parses and validates the file and builds a new set of transformers.
3. It waits until the health check of all KMS plugins in the new file succeeds. It gives up after 10 seconds, or later if the plugin timeouts are long.
4. It swaps the whole set in one step. Requests that already started finish with the old set.
5. If any step fails, the old configuration stays active, a failure is counted, and it tries again.

The last point is the reason to use it. A typing error in a hot-reloaded file is an alert, and a typing error before a restart is an API server that does not come back. It also is the danger: nothing visible happens on failure, so you must look at the metrics.

| Metric (all alpha) | Use |
|---|---|
| `apiserver_encryption_config_controller_last_config_info` | Label `hash`: the SHA-256 of the loaded file, per API server. Compare it with your file on every host |
| `apiserver_encryption_config_controller_automatic_reloads_total` | Label `status`: `success` or `failure` |
| `apiserver_encryption_config_controller_automatic_reload_last_timestamp_seconds` | When the last attempt happened |

Without automatic reload, editing the file does nothing until the API server restarts. The kubelet restarts a static pod when its *manifest* changes, not when a mounted file does.

> [!tip] Mount the directory, not the file
> The documentation's example mounts the directory `/etc/kubernetes/enc`. Keep it that way. Many tools replace a file by renaming a new one over it. A container that has the single file mounted keeps seeing the old one, because a bind mount follows the file and not its name.

## The providers and what they store

A stored value starts with a prefix in plain text. It names the provider, the format version and the key or plugin:

| Provider | Bytes in etcd, in order | Key |
|---|---|---|
| `identity` | The encoded object itself. Protobuf values start with `k8s` and a zero byte, JSON values with `{` | None |
| `aescbc` | `k8s:enc:aescbc:v1:<key name>:`, then 16 bytes initialization vector, then the object padded to a multiple of 16 | 16, 24 or 32 bytes |
| `aesgcm` | `k8s:enc:aesgcm:v1:<key name>:`, then 12 bytes nonce, the encrypted object, 16 bytes tag | 16, 24 or 32 bytes |
| `secretbox` | `k8s:enc:secretbox:v1:<key name>:`, then 24 bytes nonce, 16 bytes tag, the encrypted object | 32 bytes |
| `kms` v1 | `k8s:enc:kms:v1:<plugin name>:`, then 2 bytes length, the encrypted data key, 12 bytes nonce, the encrypted object, 16 bytes tag | Outside the cluster |
| `kms` v2 | `k8s:enc:kms:v2:<plugin name>:`, then one protobuf message (next section) | Outside the cluster |

Derived from `encryptionconfig/config.go` and the packages under `staging/src/k8s.io/apiserver/pkg/storage/value/encrypt`. A **nonce** (number used once) or initialization vector is a random value that makes two encryptions of the same data look different. A **tag** is a checksum that only the key holder can compute, so a change of the stored bytes is noticed.

The providers differ in more than speed. The first three columns follow the documentation, the last one is my reading of the source:

| Provider | Documented strength | Documented limits | Tied to the etcd key? |
|---|---|---|---|
| `aescbc` | Weak | Not recommended, because CBC is vulnerable to padding oracle attacks. It has no tag | No |
| `aesgcm` | Must be rotated every 200,000 writes | Not recommended unless key rotation is automated | Yes |
| `secretbox` | Strong | XSalsa20 and Poly1305 may not be accepted where standards require reviewed algorithms | No |
| `kms` v1 | Strongest, slow | Deprecated since v1.28, disabled by default since v1.29 | Yes |
| `kms` v2 | Strongest, fast | Needs a plugin and a key service. Stable since v1.29 | Yes |

**Why "tied to the etcd key" matters.** With `aesgcm` and `kms` the storage path is part of what the tag authenticates. An encrypted value that somebody copied to another path does not decrypt. A source comment names the limit of this: it does not detect an older value put back under the same path. Encryption at rest is meant for confidentiality, so write access to etcd must be prevented by other means.

**Why `aesgcm` has a write limit.** GCM breaks badly if one key ever uses the same nonce twice. The nonces are random and only 12 bytes long, so the risk grows with the number of writes. The source cites the standard's upper bound of 2^32 encryptions per key. The documentation asks for a new key after 200,000 writes, and you should follow it. `secretbox` has a 24-byte nonce and does not have this problem in practice. KMS v2 solves it differently, with a new key for every write.

> [!warning] A local key protects less than it seems
> Documented: a key in the configuration file protects against a compromise of etcd, but not of the control plane host, because the file is there. If etcd runs on the same host and your backup copies the whole disk, the key is in the backup beside the data. Then the encryption protects nothing. Restrict the file to the user that runs the API server, and back it up separately from etcd.

*Rule of thumb:* use `kms` v2 if you have a key service that your control plane can reach. Otherwise use `secretbox`, or `aesgcm` with automated rotation where only AES is allowed. To test the choice, write down who holds an etcd backup, and check whether that person can also get the key.

## KMS v2 in depth

### The problem

If the API server sent every Secret to an external service for encryption, each read and write would depend on the network and on somebody's rate limit. **Envelope encryption** avoids that. Data is encrypted locally with a *data encryption key* (DEK), and only that small key is encrypted by the external *key encryption key* (KEK). The KEK never leaves the service.

KMS v1 did this with a new data key per write, and asked the service to encrypt each one. KEP-3299 describes the result: after a restart, the API server needed one call per stored object before its caches were filled, and could run into the service's rate limit.

KMS v2 keeps the property "one key per write" and drops the calls.

### The key hierarchy

```mermaid
flowchart TD
  KEK["KEK, stays in the external key service, named by key_id"] -->|"encrypts, by one call"| SEED["Seed: 32 random bytes, one per API server process and key_id"]
  SEED -->|"HKDF-Expand with SHA-256 and 32 random bytes of info"| DEK["DEK: 32 bytes, used for one write only"]
  DEK -->|"AES-256-GCM"| OBJ["The object"]
```

1. At start, the API server generates a random 32-byte **seed** and asks the plugin to encrypt it. It keeps the plain seed in memory only.
2. For each write it draws 32 random bytes, called `info`, and computes a DEK from seed and `info` with **HKDF** (a standard function that derives keys from a secret). No call is needed.
3. It encrypts the object with that DEK and AES-GCM, and never uses the DEK for another write.
4. It stores the encrypted object, the `info`, the *encrypted* seed and the `key_id` together. Every stored value can therefore be decrypted by any API server that can reach the KEK.

Since each DEK is used once, the write limit of AES-GCM does not apply. The source states that the scheme sets no requirement for how often the seed changes. The documentation still recommends rotating the KEK at least every 90 days.

The stored protobuf message, `EncryptedObject`:

| Field | Content |
|---|---|
| 1 `encryptedData` | 32 bytes `info`, 12 bytes nonce, the encrypted object, 16 bytes tag |
| 2 `keyID` | The `key_id` of the KEK, in plain text, at most 1 KiB |
| 3 `encryptedDEKSource` | The encrypted seed, at most 1 KiB |
| 4 `annotations` | Optional data of the plugin, in plain text, at most 32 KiB |
| 5 `encryptedDEKSourceType` | `1` for a seed. `0`, a plain DEK, exists for data from before v1.29 |

The feature gates `KMSv2` and `KMSv2KDF` no longer exist. This is simply how the provider works.

### The plugin and its three calls

The API server does not know any cloud's API. It talks gRPC (a remote procedure call protocol) over a UNIX domain socket to a **KMS plugin**, a process on the same host. The plugin talks to the key service with its own credentials.

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - kms:
          apiVersion: v2
          name: vendor-kms-a
          endpoint: unix:///var/run/kms/plugin.sock
          timeout: 3s
      - identity: {}
```

`apiVersion` must be `v2`. If you leave it out, it defaults to `v1`, which is disabled. `name` is part of the stored prefix, may not contain `:`, and can never be changed. `timeout` defaults to 3 seconds. `cachesize` is not allowed in v2.

| Call | Direction | When |
|---|---|---|
| `Status` | Returns `version`, `healthz` and `key_id` | Regularly |
| `Encrypt` | Plain seed in, encrypted seed, `key_id` and annotations out | At start, after a reload, and when `key_id` changes |
| `Decrypt` | Encrypted seed, `key_id` and annotations in, plain seed out | When a stored value uses a seed that is not in memory |

The plugin never sees a Secret. It sees seeds.

### The Status loop and the key ID

`Status` is the heartbeat of the design. Documented: the API server polls it about every minute while the plugin is healthy, and every 10 seconds while it is not. After each good answer (derived from `rotateDEKOnKeyIDChange`):

- **Same `key_id` as before:** the seed stays, and its permission to encrypt is extended to 3 minutes from now.
- **New `key_id`:** the API server generates a new seed and calls `Encrypt`. If that answer carries the same `key_id` as `Status`, the new seed takes over. If not, the answer is thrown away and the plugin counts as unhealthy.
- **No good answer:** the old seed continues until its 3 minutes are over.

A value counts as stale when its stored `key_id` differs from the one in use. Only the KEK matters here. A value written with another API server's seed under the same KEK is not stale.

**Why is there a 3-minute limit?** It would be easy to use the last seed forever. A source comment gives the reason. An administrator who rotates the KEK must know when it is safe to rewrite all data. With the limit, after a fixed waiting time each API server either uses the new key or refuses to write. Without it, a server that had missed the change could "migrate" everything to the old key and report success. The design prefers a visible error to a silent wrong result.

**Why must a `key_id` never return?** Documented: a plugin that goes from A to B and back to A must report a new name, such as `A_001`. Otherwise values from the first period would look fresh and would not be rewritten.

### When the key service is down

| Situation | Reads | Writes of encrypted resources |
|---|---|---|
| First 3 minutes after the last good Status | Work for seeds in memory | Work |
| Later | Work for seeds in memory | Fail: `encryptedDEKSource with keyID hash ... expired at ...` |
| An API server restarts during the outage | **Fail**, because it has no seed and cannot get one | Fail |

Resources that are not encrypted with this provider are not affected. The third row is derived from `TransformFromStorage`, which first asks for a valid state, and `getCurrentState`, which has none before the first success. The API server process itself does start, and it keeps trying every 10 seconds.

> [!danger] Do not restart API servers during a KMS outage
> The running processes hold the seeds in memory and can still read. After a restart they cannot read a single Secret, and with them the controllers and kubelets that need Secrets. First restore the path to the key service. The same is true for a cluster that you shut down completely: it needs the key service before it can read its Secrets again.

**Readiness.** The check named `kms-providers` is part of `/readyz` and `/healthz`, but not of `/livez`. A dead plugin therefore makes the API server "not ready", but does not get it restarted. Restarting would be the worst reaction. The other side: a key service that all API servers share makes all of them not ready together, and a load balancer that checks `/readyz` may remove every one of them. The endpoint accepts `?exclude=kms-providers`. Whether you want that is a trade-off. You keep serving everything else, and you must watch the plugin with a separate alert.

**Loss of the KEK is final.** KEP-3299 lists recovery from a deleted KEK as a non-goal. If the KEK is gone, so is every value that depends on it, in the cluster and in all backups.

### The performance model

This model is mine, derived from the v1.38.0 source. Let *O* be the number of stored objects, *W* the number of writes, and *S* the number of different encrypted seeds that occur in etcd.

| Event | KMS v1 | KMS v2 |
|---|---|---|
| One write | 1 `Encrypt` | 0 calls, one key derivation and AES in memory |
| One read, key in memory | 0 calls | 0 calls |
| API server start | up to *O* `Decrypt` | 1 `Encrypt`, about *S* `Decrypt` |
| Rewriting all objects | *O* `Encrypt` | 0 extra calls |
| Health | 1 `Encrypt` and 1 `Decrypt` per check | 1 `Status` per check |

How large is *S*? Each API server process creates one seed at start, one after each configuration reload, and one after each KEK change. A seed disappears from etcd when the last object written with it is changed. An update that changes nothing does not help while the KEK is the same, because such a value is not stale. After a KEK change it does. So *S* grows with the number of restarts since the last KEK rotation with a full rewrite, not with the number of objects. The metric `apiserver_envelope_encryption_dek_source_cache_size` shows it, and its help text calls it an approximation of the number of decrypt calls after a restart.

For v1, reads depend on a cache of recently used data keys with 1,000 entries by default (`cachesize`). With more objects than entries, a full list always runs through more keys than fit, so it finds almost none of them in the cache.

KEP-3299 reports benchmarks of v2: no significant increase in the duration of a REST call, and up to 14% more memory.

The documentation gives plugin authors targets: under 100 ms for `Encrypt` and under 10 ms for `Decrypt`, and it warns that thousands of `Decrypt` calls may arrive at start. Build a plugin for that number. In v2, expect far fewer.

### KMS v1

Do not start with v1. It needs `--feature-gates=KMSv1=true`, and the documentation describes it as deprecated. If you still use it, move to v2 like to any other new provider. Add the v2 entry with a **different name**, keep the v1 entry below it, rewrite all objects, and then remove v1.

## Changing keys without losing a read

### The one rule

Two API servers can run with different configurations for a while, because you change them one after the other. Name the four configurations of a rotation from `old` to `new`:

| Name | Key list | Writes with | Can read |
|---|---|---|---|
| A | `old` | old | old |
| B | `old`, `new` | old | old and new |
| C | `new`, `old` | new | old and new |
| D | `new` | new | new |

Which pairs may run at the same time? A server must be able to read what another one writes:

| Together | Works? | Why |
|---|---|---|
| A and B | Yes | Both write old, both read old |
| B and C | Yes | Both read everything |
| C and D | Only after all objects are rewritten | D cannot read old values |
| A and C | **No** | C writes new values, which A cannot read |
| B and D | **No** | B still writes old values, which D cannot read |

So the only safe path is A, B, C, rewrite, D, and **every server must finish one step before any server starts the next**. Skipping B looks harmless in a cluster with one API server, and it is. With three, it means that for some minutes two servers fail to read some Secrets. The failure is wide. A list fails as a whole if one object in it cannot be decrypted, and a watch ends with an error.

### Rotating a local key, step by step

This is the documented procedure, with the state after each step added by me.

| Step | Action | New writes | Objects stored with `old` | Objects stored with `new` |
|---|---|---|---|---|
| 0 | Starting point, A everywhere | old | Readable | None exist |
| 1 | Add `new` as the **second** key on all control plane hosts. Restart or reload each API server | old | Readable | None exist, but all servers could read them |
| 2 | Back up the new key, separately from etcd backups | old | Readable | None exist |
| 3 | Move `new` to **first** place on all hosts. Restart or reload each | new | Readable | Readable on all servers |
| 4 | Confirm on every server that the new file is loaded | new | Readable | Readable |
| 5 | Rewrite all objects | new | Fewer and fewer | Readable |
| 6 | Verify that no value with `old` remains | new | None exist | Readable |
| 7 | Remove `old` on all hosts | new | **Not readable**: check step 6 first | Readable |
| 8 | Keep `old` in safe storage as long as any etcd backup from before step 6 exists | new | Only in backups | Readable |

The keys section at step 3:

```yaml
providers:
  - secretbox:
      keys:
        - name: key-2027-03
          secret: <new key, base64>
        - name: key-2026-12
          secret: <old key, base64>
```

**Give every key a new name.** The name is stored with the value and selects the key. Two keys with the same name in different years make it impossible to see which one a value needs. `aescbc` makes it worse. It has no tag, so a wrong key is noticed only by its padding, and about 1 in 256 wrong decryptions would pass that check and return garbage (my estimate from the padding rule in `aes.go`: the last byte only has to be `0x01`).

> [!warning] Old backups need old keys
> An etcd snapshot contains the values as they were stored. If you restore a snapshot from before the rotation without the old key, no Secret in it is readable. Store keys with a label that says which backups need them. See [[07 - Backup, Restore and Disaster Recovery]].

### Rewriting all objects

**Storage version migration** does it inside the cluster. It is stable and on by default since v1.37:

```yaml
apiVersion: storagemigration.k8s.io/v1
kind: StorageVersionMigration
metadata:
  name: secrets-key-2027-03
spec:
  resource:
    group: ""
    resource: secrets
```

The storage version migrator, a controller in `kube-controller-manager`, sends an empty patch for each object that is not newer than the time at which the migration began. The API server sees a stale value and writes it with the first key. Wait for the condition `Succeeded`. Things to know (derived from `pkg/controller/storageversionmigrator`):

- One object is one run. A finished migration does nothing more. Create a new one, with a new name, for the next rotation.
- It skips an object that somebody changes at the same time, because that change was a rewrite already. This is true only if the server that handled it had the new configuration. So do step 4 first.
- Values never leave the control plane. The patches contain no secret data.

**The classic command** is documented as well:

```bash
kubectl get secrets --all-namespaces -o json | kubectl replace -f -
```

It sends every Secret of the cluster to the machine where you run it and back. If a write conflicts, run it again. *Rule of thumb:* prefer the migration object. To test, compare the two in the audit log.

### Verifying

1. **The active file.** Compare the `hash` label of `apiserver_encryption_config_controller_last_config_info` on each API server with the `sha256sum` of your file. Ask each server directly, not through the load balancer.
2. **The stored value.** On a control plane host you administer, look at the first bytes of one object:

   ```bash
   etcdctl --cacert=/etc/kubernetes/pki/etcd/ca.crt \
     --cert=/etc/kubernetes/pki/etcd/server.crt \
     --key=/etc/kubernetes/pki/etcd/server.key \
     get /registry/secrets/default/test --print-value-only | head -c 60 | hexdump -C
   ```

   You want to see `k8s:enc:`, the provider and the new key name.
3. **All values.** The counter `apiserver_storage_transformation_operations_total` has the labels `resource`, `transformation_type` and `transformer_prefix`. After an API server restart it starts from zero, and the server reads every Secret to fill its cache. A series for `secrets` and `from_storage` with the old prefix or the old key name (`key-2026-12:`) means that old values remain. For KMS v2, look at `apiserver_envelope_encryption_key_id_hash_total` with `transformation_type="from_storage"`: it shows a hash of each `key_id` that was read.

### Rotating the KEK with KMS v2

You do not touch the configuration at all. Documented:

1. Rotate the KEK in the key service. Keep the old version enabled for decryption.
2. The plugin notices it after *N* minutes and returns a new `key_id`. Each API server notices it at its next Status call and switches to a new seed.
3. Wait `3 + N + M` minutes. *M* is a reserve, at least 5 minutes. Or watch `apiserver_envelope_encryption_key_id_hash_status_last_timestamp_seconds` until all servers report the new hash.
4. Rewrite all objects and verify.
5. Disable the old KEK version only when no object and no backup needs it. Disable first and delete much later, because deletion cannot be undone.

If your key service rotates automatically, check what the plugin reports. If the `key_id` stays the same, the API server sees no rotation, and nothing becomes stale.

### Turning encryption on or off, or changing the provider

These are the same four states with other names. `identity` behaves like a key:

| Goal | B: add for reading | C: put first | D: remove |
|---|---|---|---|
| Turn on | `identity`, `new` | `new`, `identity` | `new` |
| Change provider | `old`, `kms` | `kms`, `old` | `kms` |
| Turn off | `old`, `identity` | `identity`, `old` | No configuration |

> [!warning] With several API servers, do not skip step B here either
> The documentation's examples for these three changes go directly to state C, one API server after the other. The servers that have not changed yet then cannot read what the changed ones write. A server without the file refuses encrypted values with `identity transformer tried to read encrypted data`, and a server that lists only `old` refuses plain values and values from the KMS. The same page asks you to plan the change so that every API server can always decrypt the stored data. State B is how you do that.

Removing `identity` at the end has a purpose. Documented: it stops the API server from reading plain values, even by accident. A value that somebody writes to etcd in plain form is then refused.

> [!warning] "Your only recourse is to delete it from etcd" is no longer true
> The encryption page says this about objects that no key can decrypt. Since v1.37 there is a supported way through the API: a delete request with the option `ignoreStoreReadErrorWithClusterBreakingPotential: true`, from a user who has the verbs `delete` and `unsafe-delete-ignore-read-errors` on the resource (feature gate `AllowUnsafeMalformedObjectDeletion`, beta, on by default). It skips finalizers and preconditions. In both cases the data is lost. Look for the old key first: a missing key can be put back, a deleted object cannot.

## Secrets in Git

A declarative cluster wants every manifest in Git, and a Secret manifest with real values must not be there. Base64 is an encoding, not a protection. Two tools solve this by encrypting the values. They differ in **who decrypts**.

### Sealed Secrets

Version described: v0.41.2, API `bitnami.com/v1alpha1`. The project supports only its latest version.

A controller in the cluster holds a private RSA key. The command `kubeseal` encrypts with the matching public key. The result, a `SealedSecret`, may be stored anywhere. When it is applied, the controller decrypts it and creates a normal Secret with an owner reference.

```yaml
apiVersion: bitnami.com/v1alpha1
kind: SealedSecret
metadata:
  name: db
  namespace: shop
spec:
  encryptedData:
    password: <output of kubeseal>
  template:
    type: Opaque
```

**Format of one value**, before base64: 2 bytes length, a random AES-256 session key encrypted with RSA-OAEP, and the value encrypted with that session key and AES-GCM.

**Scope.** Everybody can encrypt, and a user could copy someone else's `SealedSecret` into a namespace of their own to have it decrypted there. Therefore namespace and name are bound into the encryption by default (`strict`). If you change either, decryption fails. `namespace-wide` allows a new name, and `cluster-wide` allows any place. *Rule of thumb:* stay with `strict`.

**Key renewal is not key rotation.** The controller creates a new key pair every 30 days and seals new values with it. Old keys stay forever, because old `SealedSecret` objects in Git still need them. Two consequences:

- If a private key leaks, everything ever sealed with it is exposed, also what is in the Git history. Sealing again does not help. Documented order: first create a new sealing key, then change the real passwords, then seal the new ones.
- The keys are ordinary Secrets in the controller's namespace. Whoever can read them can decrypt your repository. They also are the only way to use the repository in a new cluster, so back them up after each renewal, and protect the backup like a master password.

### SOPS

Version described: v3.13.3. SOPS is a command-line tool for encrypted files, not a Kubernetes component. It encrypts the *values* of a YAML or JSON file and leaves the keys readable, so a diff still shows what changed.

Each file has its own random 256-bit data key. The data key is stored in the file several times, encrypted once for each configured **master key**: a cloud KMS key, a Vault or OpenBao transit key, an `age` key or a PGP key. Whoever can use **one** of them can decrypt the file, unless you configure key groups that must act together. A message authentication code over all values detects added or removed entries.

For Kubernetes manifests, encrypt only the data, so that tools can still read `kind` and `metadata`. The rules live in `.sops.yaml`:

```yaml
creation_rules:
  - path_regex: \.secret\.yaml$
    encrypted_regex: ^(data|stringData)$
    age: <public key of the cluster>,<public key of the recovery team>
```

Kubernetes cannot read such a file. Something must decrypt it before it is applied:

- **A controller in the cluster.** Flux decrypts SOPS files in its kustomize-controller, with a key from a Secret or from a cloud KMS (Flux documentation, read 2026-12-28).
- **A pipeline.** Then the pipeline holds the key and sees every value.
- **A plugin in Argo CD.** This injects the values while Argo CD generates manifests, and the results are cached in plain form in Redis. The Argo CD documentation (read 2026-12-28) strongly recommends the other way: a tool in the destination cluster that fills in the values, such as Sealed Secrets or ESO. More in [[03 - GitOps and Progressive Delivery]].

**Removing a person.** Documented order: remove the key from `.sops.yaml`, run `sops updatekeys`, then `sops rotate` for a new data key. The person can still decrypt every old version in the Git history. Only changing the real passwords ends their access.

### Sealed Secrets or SOPS

| | Sealed Secrets | SOPS |
|---|---|---|
| Who can decrypt | One controller in one cluster | Everyone with access to a master key |
| Can the author read it again? | No | Yes, if they hold a key |
| Same file for several clusters | Only if they share the sealing key | Yes, add a key per cluster |
| Where the private key lives | A Secret in the cluster | A KMS, or wherever you keep it |
| Audit of decryption | None outside the cluster | The log of the KMS |
| After the cluster is lost | You need the backup of the sealing keys | Nothing special with a KMS |

Both end with an ordinary Secret in the cluster. You still need encryption at rest and RBAC.

## Secrets from an external store

The alternative is to keep values out of Git completely. Git contains a *reference* ("the key `password` of the entry `shop/db`"), and a component fetches the value. The gains are one place for changes, an audit log of accesses, and, with stores that support it, credentials that are created on demand and expire. The price is a system that must be reachable.

How does the component prove who it is? A stored password would only move the problem. The good answer is the pod's or operator's service account token, a short-lived signed identity that the store checks ([[04 - Service Accounts and Workload Identity]]).

### External Secrets Operator

Version described: v3.0.0, released 2026-12-18. The project supports only the latest minor version and tests this one with Kubernetes 1.37.

ESO copies values from a store into Secrets. A `SecretStore` says where and how to log in. An `ExternalSecret` says what to fetch.

```yaml
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: vault
  namespace: shop
spec:
  provider:
    vault:
      server: https://vault.example.com:8200
      path: kv
      version: v2
      auth:
        kubernetes:
          mountPath: kubernetes
          role: shop
          serviceAccountRef:
            name: web
            audiences:
              - vault
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: db
  namespace: shop
spec:
  refreshInterval: 15m
  secretStoreRef:
    kind: SecretStore
    name: vault
  target:
    name: db
  data:
    - secretKey: password
      remoteRef:
        key: shop/db
        property: password
```

The operator requests a token for the service account `web`, logs in, reads the entry and writes the Secret `db`. Then it repeats this every `refreshInterval`.

| Field | Default | Meaning |
|---|---|---|
| `refreshInterval` | `1h0m0s` | How often it reads the store again |
| `refreshPolicy` | `Periodic` | Or `OnChange` (only when the `ExternalSecret` changes), or `CreatedOnce` |
| `target.creationPolicy` | `Owner` | The Secret is deleted together with the `ExternalSecret` |
| `target.deletionPolicy` | `Retain` | If the store returns nothing, the Secret stays as it is |

Two behaviours to know (derived from `externalsecret_controller.go`):

- **If the store is down, the Secret stays.** The condition `Ready` becomes false with reason `SecretSyncedError`, and pods continue with the last value. The store is needed for changes, not for every pod start.
- **With `Retain`, an empty answer counts as success.** If the entry was deleted in the store and nothing comes back, the reason is still `SecretSynced`. The old password lives on in the cluster.

**Security.** By default the controller can read and write every Secret in the cluster and can create tokens for every service account. Its own threat model names "organisation takeover" as the highest impact. Documented measures: `scopedRBAC` for one namespace, `rbac.serviceAccountTokenCreate: false` with precise roles instead, and conditions on each `ClusterSecretStore` that limit the namespaces that may use it. Anyone who may write an `ExternalSecret` can fetch whatever the store's login may read. Give each namespace a `SecretStore` with a narrow role. Since v3.0 the chart no longer lets the Kubernetes roles `edit` and `admin` write stores.

### Secrets Store CSI Driver

Version described: v1.6.2, API `secrets-store.csi.x-k8s.io/v1`. It follows the Kubernetes versions that are supported upstream.

This driver avoids the Secret object. It is a CSI driver ([[03 - CSI and How Storage Drivers Work]]) that mounts values as files when a pod starts. A `SecretProviderClass` lists what to fetch, and a **provider**, a second DaemonSet, talks to the specific store.

1. A pod with a `csi` volume is bound to a node. The kubelet asks the driver on that node to publish the volume.
2. The driver mounts a `tmpfs` (a file system in memory) and calls the provider, passing on tokens of the pod's service account if they are configured.
3. The provider logs in to the store as that service account and returns the values. The driver writes them.
4. The containers start.

```yaml
apiVersion: secrets-store.csi.x-k8s.io/v1
kind: SecretProviderClass
metadata:
  name: web-db
  namespace: shop
spec:
  provider: vault
  parameters:
    roleName: shop
    objects: |
      - objectName: db-password
        secretPath: kv/data/shop/db
        secretKey: password
---
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  serviceAccountName: web
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: secrets
          mountPath: /etc/web-db
          readOnly: true
  volumes:
    - name: secrets
      csi:
        driver: secrets-store.csi.k8s.io
        readOnly: true
        volumeAttributes:
          secretProviderClass: web-db
```

What this changes:

- **Nothing in etcd and nothing to `get`.** The API contains references and version identifiers (in `SecretProviderClassPodStatus`), but no values.
- **The store is needed at every pod start.** If it is down, no new pod starts, also after a node failure. ESO does not have this dependency.
- **`secretObjects` brings the Secret back.** This optional field copies the mounted values into a Secret, for example for environment variables. It needs `syncSecret.enabled`, and then the advantage of the first point is gone. The Secret exists only while a pod mounts the volume.
- **The driver is privileged on every node**, because it must mount into other pods. Documented: treat it as such. Users should not be able to modify it or `SecretProviderClassPodStatus` objects.
- **Rotation is alpha and off by default.** With `enableSecretRotation: true`, the kubelet calls the driver again at each regular sync of the pod, and the driver asks the store if its interval of 2 minutes (default) has passed.

### Vault: three integrations

HashiCorp Vault is a secret store that can also *create* credentials, such as a database user that expires after an hour. HashiCorp's documentation pages (read 2026-12-28) list Kubernetes 1.32 to 1.36 as supported, and the change logs of the versions below name 1.37 as tested. Besides ESO there are three official ways into a cluster:

| | Agent Injector (vault-k8s v1.8.0) | CSI provider (v1.8.0) | Vault Secrets Operator (v1.6.2) |
|---|---|---|---|
| Form | Mutating webhook adds a Vault Agent container to the pod | Provider for the Secrets Store CSI Driver | Operator that writes Secrets |
| Configured by | Pod annotations | `SecretProviderClass` | `VaultAuth`, `VaultStaticSecret`, `VaultDynamicSecret`, `VaultPKISecret` |
| Logs in to Vault as | The pod's service account | The pod's service account | A service account named in `VaultAuth` |
| Value ends in | A memory volume in the pod, `/vault/secrets` | A `tmpfs` volume in the pod | A Secret in etcd |
| Renewal while the pod runs | By the agent sidecar | Leases by a Vault Agent beside the provider. New values need the driver's rotation | By the operator, which can also restart workloads |
| Cost | One more container per pod | A DaemonSet | One operator |

**Agent Injector.** The agent logs in, renders templates to files, and keeps them fresh:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
      annotations:
        vault.hashicorp.com/agent-inject: "true"
        vault.hashicorp.com/role: shop
        vault.hashicorp.com/agent-inject-secret-db: database/creds/shop
    spec:
      serviceAccountName: web
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

An init container fetches the values before the application starts, and a sidecar renews them. Vault Agent renews a renewable lease after two thirds of its lifetime, and reads values without a lease, such as entries of the KV engine, every 5 minutes by default. In the Vault Helm chart v0.35.0 the webhook has `failurePolicy: Ignore`. If the injector is down, pods are created **without** the agent, and the application starts without its password. That is a clear failure, but it happens in the application. The reasons for and against `Fail` are in [[05 - Admission Control, Webhooks and CEL Policies]].

**Vault Secrets Operator (VSO).** It is close to ESO, for Vault only:

```yaml
apiVersion: secrets.hashicorp.com/v1beta1
kind: VaultAuth
metadata:
  name: web
  namespace: shop
spec:
  method: kubernetes
  mount: kubernetes
  kubernetes:
    role: shop
    serviceAccount: web
    audiences:
      - vault
---
apiVersion: secrets.hashicorp.com/v1beta1
kind: VaultStaticSecret
metadata:
  name: db
  namespace: shop
spec:
  vaultAuthRef: web
  type: kv-v2
  mount: kv
  path: shop/db
  refreshAfter: 5m
  destination:
    name: db
    create: true
  rolloutRestartTargets:
    - kind: Deployment
      name: web
```

Set `refreshAfter`. Without it there is no periodic refresh (derived from `vaultstaticsecret_controller.go`). `rolloutRestartTargets` solves the reload problem: when the value changes, the operator starts a rollout. The operator can also store Vault tokens and leases in Secrets of its own namespace, to survive a restart. Its threat model recommends encrypting that cache with Vault's transit engine. With a Vault Enterprise license there is a separate CSI driver that avoids Secrets.

**How Vault checks a pod.** The `kubernetes` login method sends the pod's token to the TokenReview API, so the token of a deleted pod stops working soon after the pod is gone. The `jwt` method checks only the signature. It works without a connection to the cluster, but tokens stay valid until they expire. In both cases bind the Vault role to exact service account names, exact namespaces and an audience. Then a token made for Vault is useless elsewhere, and other tokens are useless for Vault.

### What each approach protects

This comparison is mine, derived from the mechanisms above. "Yes" means that this reader can still get the plain value.

| Approach | Reader of Secrets in the API | Holder of an etcd backup | root on the node of the pod | Someone who can create pods in the namespace | Reader of the Git repository | Extra parties who can read everything |
|---|---|---|---|---|---|---|
| Plain Secret, manifest in Git | Yes | Yes | Yes | Yes | **Yes** | None |
| Secret + local key encryption | Yes | No, unless the key is in the backup | Yes | Yes | Depends on Git | Holder of the key file |
| Secret + KMS v2 | Yes | No, unless they can use the KEK | Yes | Yes | Depends on Git | Whoever may use the KEK **and** has the data |
| Sealed Secrets | Yes | Yes, and also the sealing keys | Yes | Yes | No | The controller, readers of its namespace |
| SOPS | Yes | Yes | Yes | Yes | No | Holders of a master key, the decrypting pipeline or controller |
| External Secrets Operator, VSO | Yes | Yes | Yes | Yes | No | The operator, the store's administrators |
| Secrets Store CSI Driver without sync | **No** | **No** | Yes | Yes, with the right service account | No | The driver and provider on each node, the store's administrators |
| Vault Agent Injector | **No** | **No** | Yes | Yes, with the right service account | No | The store's administrators |

Read it by column:

- **etcd backup:** every tool that ends in a Secret needs encryption at rest in addition. With Sealed Secrets it matters twice, because an unencrypted backup also contains the private sealing keys.
- **Node and pod creator:** no approach changes these. The process needs the plain value, so the machine it runs on has it. Only separate nodes, separate namespaces and short lifetimes reduce the damage.
- **Extra parties:** each tool adds a new component that can read a lot. Include it in your threat model.

**The best secret is none.** If the other system accepts a service account token or a certificate as identity, there is nothing to store, leak or rotate.

### Choosing

*Rule of thumb*, to be tested by walking through the table above with the readers you really worry about:

| Situation | Start with |
|---|---|
| Small cluster, everything in Git, no external store | Sealed Secrets, or SOPS if people or several clusters must share files |
| A store exists, applications expect Secrets or environment variables | ESO, or VSO if the store is Vault |
| Values must not be in etcd or readable through the API | Secrets Store CSI Driver or Vault Agent Injector |
| Credentials should be created on demand and expire | Vault with the injector or VSO `VaultDynamicSecret` |
| Any of them, if Secrets exist at the end | Plus encryption at rest, with KMS v2 if possible |

## Rotation and reload

Encryption keys are only half of the topic. The passwords themselves must change regularly, and at once after a leak. Three things must happen: the store gets a new value, the value reaches the pod, and the *process* uses it.

### How long the value takes

| Path | Delay until the file in the pod is new |
|---|---|
| Secret changed directly | One pod sync, 60 to 90 s ([[09 - ConfigMaps, Secrets and the Downward API]]) |
| ESO | `refreshInterval` (1 h by default) + one pod sync |
| VSO `VaultStaticSecret` | `refreshAfter`, shortened by a random amount, + one pod sync |
| Secrets Store CSI Driver with rotation | At most the 2-minute interval + one pod sync |
| Vault Agent sidecar | Up to 5 min for KV values. Leases are renewed in time |
| Environment variable, by any path | Never. The container must restart |

### How the process learns about it

- **The application watches the mounted directory** and loads the new value. This is the best solution and needs code.
- **A rollout.** VSO can start one. For other tools there is Reloader (v1.4.25), a controller that restarts workloads when a Secret they use changes, with the annotation `reloader.stakater.com/auto: "true"`. It needs `get`, `list` and `watch` on Secrets, so it is one more reader.
- **A new name per version,** so that the rollout can be stopped and undone. This is explained in [[09 - ConfigMaps, Secrets and the Downward API]].

### Rotating without an outage

If you change the database password first, each pod fails until it has the new value. If you change the Secret first, each pod that restarts fails. No order works as long as only one password is valid. So overlap them:

1. **Create** a second credential. Both are valid.
2. **Distribute** it: write it to the store, and wait for the longest delay in the table above.
3. **Switch** all consumers, by reload or rollout, and check that all of them have changed.
4. **Verify** at the target system that nobody uses the old credential any more. Its log is the only proof.
5. **Revoke** the old one.

This is the same rule as for encryption keys: first readable everywhere, then used, then the old one removed. After a leak you may have to revoke first and accept the outage. Decide this in advance for each credential.

## Common leaks

| Leak | How it happens | Prevention |
|---|---|---|
| **Broad RBAC** | `list` on Secrets "only to see the names", wildcards, `edit` for a dashboard | No `list` or `watch` for humans. Use `get` with `resourceNames` |
| **etcd backups** | Snapshots go to an object store with other readers. The documentation says to encrypt snapshot files | Encryption at rest, encrypted snapshots, separate storage for keys |
| **Audit log** | A policy with level `Request` or `RequestResponse` for Secrets records the bodies | Level `Metadata` for `secrets`, as in the documentation's example policy ([[03 - Events, Audit Logs and Tracing]]) |
| **The kubectl annotation** | Client-side `kubectl apply` of a Secret stores a copy of the manifest, with the data, in `kubectl.kubernetes.io/last-applied-configuration`. Tools that hide `data` may show annotations | Server-side apply, or a controller that writes the Secret |
| **`kubectl describe`** | It hides values, except the token of a `kubernetes.io/service-account-token` Secret, which it prints (`describe.go`) | Do not use such Secrets |
| **Environment dumps** | Crash reports, debug pages and child processes contain the environment | Files instead of variables |
| **Command-line arguments** | Visible in the process list and in the pod spec | Files |
| **Application logs** | Connection strings in error messages | Mask in the application, search the logs for a known test value |
| **Custom resources and ConfigMaps** | Fields with passwords are not covered by a configuration that lists only `secrets`, and the default `view` role reads ConfigMaps | References to Secrets instead. Encrypt such resources too |
| **Helm values** | Helm stores its release information in Secrets by default, and that includes the values you pass | See [[02 - Helm]] |
| **Generated manifests** | Caches of GitOps tools and pipeline artifacts hold rendered Secrets | Fill in values in the destination cluster |
| **Swap** | Memory-backed files can be written to disk | The kubelet mounts its volumes with `noswap` where the kernel supports it. The Secrets Store CSI Driver documentation asks for swap to be off |

> [!tip] After a leak
> Rotate the credential, not the encryption. Re-encrypting, sealing again or deleting a Git commit does not make a known password secret again.

## Worked examples

> [!info] These examples are illustrative
> Nothing here was run on a cluster. Sizes, call counts and times were calculated from the formats, defaults and timers in the v1.38.0 source and in the tools' sources. Values that I chose are marked as assumptions.

### Example 1: what one Secret looks like in etcd

Assume an encoded Secret of 400 bytes, a key named `key1`, a plugin named `mykms`, a `key_id` of 64 characters, and an encrypted seed or data key of 100 bytes.

| Provider | Prefix | Added after the prefix | Total | Overhead |
|---|---|---|---|---|
| `aescbc` | 23 | 16 vector + 16 padding | 455 | 55 |
| `aesgcm` | 23 | 12 nonce + 16 tag | 451 | 51 |
| `secretbox` | 26 | 24 nonce + 16 tag | 466 | 66 |
| `kms` v1 | 21 | 2 length + 100 key + 12 + 16 | 551 | 151 |
| `kms` v2 | 21 | 32 info + 12 + 16, 64 `keyID`, 100 seed, 9 protobuf framing | 654 | 254 |

The padding in the first row is 16 and not 0, because 400 is a multiple of 16 and the format always adds at least one byte. For v2 the framing is 3 bytes for `encryptedData`, 2 for `keyID`, 2 for the seed and 2 for the type.

With 20,000 Secrets, KMS v2 adds 20,000 x 254 bytes, about 5 MB. That is not a reason against it.

### Example 2: calls to the key service

Assumptions: 20,000 Secrets, 3 API servers, 10 ms per `Decrypt` and 100 ms per `Encrypt` (the documentation's upper targets), one call after another.

| Event | KMS v1 | KMS v2, 6 seeds in etcd |
|---|---|---|
| One API server starts and lists all Secrets | 20,000 x 10 ms = 200 s | 1 x 100 ms + 6 x 10 ms = 160 ms |
| The next full list from etcd in v1, cache of 1,000 | Again up to 20,000 calls | 0 calls |
| All Secrets are rewritten | 20,000 x 100 ms = 2,000 s, about 33 minutes | 0 calls |

Why 6 seeds? Suppose that all Secrets were rewritten after the last KEK rotation, while seeds 1 to 3 were in use. Then each API server restarted once, for an upgrade, and wrote some Secrets with seeds 4 to 6. After ten more rolling restarts there could be 36 seeds, and a start would need 36 calls or 360 ms. The next KEK rotation with a full rewrite brings the number back to at most 3.

### Example 3: how long an `aesgcm` key lasts

The documented limit is 200,000 writes per key.

- **Only Secrets, 500 writes per day** (assumption): 200,000 / 500 = 400 days.
- **`*.*`, 50 nodes.** Each kubelet renews its Lease every 10 seconds, which is 5 writes per second for 50 nodes. 200,000 / 5 = 40,000 seconds, about **11 hours**, from Leases alone.

This is why `*.*` with `aesgcm` needs either an exemption for Leases and Events, or another provider.

### Example 4: the KMS plugin dies

The API server is probed at `/readyz` every second and needs three failures to become not ready (kubeadm's settings). The plugin's timeout is 3 s. The last good `Status` was at t = 0.

1. t = 5 s: the plugin process ends. Nobody notices. The good result is reused for 20 s.
2. t = 20 s: the next probe triggers a `Status` call. It waits for the socket until the timeout.
3. t = 23 s: the check fails. The next two probes get the stored error, and at about t = 25 s the API server is not ready.
4. t = 180 s: the seed's permission to encrypt ends. From now on every create or update of a Secret fails. Reads continue.
5. You restart the plugin at t = 600 s. A good `Status` with the same `key_id` extends the same seed, and writes work again. No new seed and no `Encrypt` call are needed.

If you had restarted the API server instead at t = 300 s, reads would have stopped as well.

### Example 5: scheduling a KEK rotation

The plugin looks for a new key version every 10 minutes (assumption), so *N* = 10. With the recommended *M* = 5, the migration may start 3 + 10 + 5 = **18 minutes** after the rotation.

What if one API server cannot reach its plugin during that time? Its seed expires 3 minutes after its last good `Status`. When the migration starts, writes through this server fail with an error. The migration does not report success, and no object is silently written with the old key. That is the purpose of the 3-minute limit.

### Example 6: a password change with ESO

`refreshInterval` is 15 minutes, and the application reads its file again when it changes. The new password is written to the store at t = 0. The last refresh was just before.

1. t = 15:00: ESO reads the store and updates the Secret.
2. t = 15:00 to 16:30: the kubelets swap the files at the next sync of each pod.
3. The application on the last pod uses the new password at about t = 16:30.

So the old password must stay valid for at least 16.5 minutes. With the default of one hour it is 61.5 minutes. A team that revokes the old password "after five minutes" causes an outage that repairs itself about ten minutes later.

### Example 7: the size of a sealed value

A 10-character password, sealed with the default 4096-bit RSA key: 2 bytes length + 512 bytes encrypted session key + 10 bytes value + 16 bytes tag = 540 bytes. In base64 that is 720 characters. A `SealedSecret` with twenty short values is therefore larger than 14 KB, and this is normal.

## Good practice

- **Encrypt Secrets at rest.** Documented as a basic measure, in the Secrets page and the security checklist.
- **Prefer KMS v2 to a local key.** Documented: a raw key in the file improves security only moderately.
- **Use the same file on every API server.** Documented: a difference can mean that a server cannot decrypt data. Compare the hashes.
- **Never add a new key in first place directly.** Documented in the rotation procedure: second place first, on all servers.
- **Remove `identity` when all data is encrypted.** Documented.
- **Back up the key separately, and test a restore.** Documented: if you lose all copies of the key, the affected objects must be deleted. *Rule of thumb:* do the restore test with an old snapshot after each rotation.
- **Practise the rotation before you need it.** *Rule of thumb:* a procedure that was never run will not be run well during an incident. To test, rotate in a test cluster and list the Secrets through each API server after each step.
- **Give `list` and `watch` on Secrets only to system components.** Documented.
- **Use short-lived credentials.** Documented as a way to limit the damage of an exposed Secret.
- **Use separate namespaces to isolate access to Secrets.** Documented.
- **Set the refresh interval from your rotation plan.** *Rule of thumb:* the overlap of two credentials must be longer than refresh interval + 90 s + reload. To test, change a harmless value and measure when the last pod has it.
- **Alert on the operator's sync state.** *Rule of thumb:* ESO, VSO and Sealed Secrets fail quietly, because the old Secret still works. To test, break the login of a test store and see whether anyone is notified.
- **Alert on many Secret reads by one subject.** Documented as an audit rule.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| API server does not start after a configuration change | Invalid file: wrong key length, two providers in one item, a masked resource | Read its log on the host. Restore the previous file |
| `identity transformer tried to read encrypted data` | This API server has no encryption configuration, or none for this resource, but the data is encrypted | Give it the same file as the others |
| `no matching prefix found` | The provider that wrote the value is not in the list, or the value is plain and `identity` was removed | Add the provider back at the end, rewrite, remove again |
| `no matching key was found for the provided AES transformer` (or `Secretbox`) | The key with that name is missing | Add the old key back in second place |
| Secrets readable through one API server and not through another | Configurations differ, a step of the rotation was skipped | Compare the hashes, go back to state B or C everywhere |
| `kubectl get secrets -A` fails with `failed to read one or more secrets from the storage` | One or more objects cannot be decrypted, and a list fails as a whole | The error names the storage keys. Find the right key. Delete only as a last resort |
| Creating a Secret fails, reading works, message with `expired at` | KMS plugin unreachable for more than 3 minutes | Restore the plugin. Do not restart the API server |
| All API servers are not ready at the same time | The shared key service is down and `/readyz` contains `kms-providers` | Restore it, or exclude the check on purpose |
| `failed to rotate DEK` with different key ID hashes | The plugin returns different `key_id` values in `Status` and `Encrypt` | Fix the plugin. During a KEK rotation it may be temporary |
| Configuration changed, nothing happens | No automatic reload and no restart, or the reload failed | Look at the hash and the reload metrics |
| Old values remain although the migration `Succeeded` | It ran before all API servers had the new order | Confirm the hashes, create a new migration |
| Restored cluster cannot read Secrets | The snapshot is older than the last rotation | Add the old key as an additional key |
| Sealed Secret is not decrypted: `no key could decrypt secret` | Name or namespace changed, or the cluster has other sealing keys | Seal again, or restore the sealing keys |
| `ExternalSecret` is `Ready` but the value is old | The entry was deleted in the store and the policy is `Retain`, or the interval is not over | Check the store, set `deletionPolicy` on purpose |
| Pod hangs in `ContainerCreating` with a `FailedMount` event for the CSI volume | Store or provider unreachable, wrong role, missing `SecretProviderClass` | Read the event, then the driver and provider logs on that node |
| Application starts without its Vault file | The injector webhook was down and `failurePolicy` is `Ignore` | Recreate the pod. Consider `Fail` with a narrow selector |
| Password rotated, application fails until it is restarted | It reads the value only at start, or from a variable | Reload in the application, or trigger a rollout |

## Debugging

Find out first which layer has the problem. Work from the API towards the process.

1. **Can the API server read the object?** Ask for one object by name, then for the list. If the single object works and the list fails, another object in the list is broken.

   ```bash
   kubectl -n shop get secret db -o name
   kubectl -n shop get secrets -o name
   ```

2. **Is it the same on every API server?** Repeat the request with `--server=https://<host>:6443` for each control plane host. Different answers mean different configurations.
3. **Which configuration is loaded?** Compare the hash metric with the file, as described under Verifying.
4. **Is the key service healthy?** `kubectl get --raw '/readyz?verbose'` lists the check `kms-providers` when KMS v2 is used. Then look at `apiserver_envelope_encryption_kms_operations_latency_seconds`, with the labels `method_name` and `grpc_status_code`, and at the log of the plugin. Each `Encrypt` and `Decrypt` call has a UID that the API server logs at verbosity 6 and that a good plugin logs too.
5. **Was the Secret created?** For operators, look at the conditions of the source object before you look at the Secret:

   ```bash
   kubectl -n shop describe externalsecret db
   kubectl -n shop describe sealedsecret db
   kubectl -n shop describe vaultstaticsecret db
   ```

6. **Is the value the right one?** Do not print it. Compare the version or time that the tool reports, or compare lengths with `kubectl describe secret`.
7. **Does the pod have it, and does the process use it?** Continue with the steps in [[09 - ConfigMaps, Secrets and the Downward API]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| How often `Status` is called | About every minute when healthy (Using a KMS provider) | A background loop runs every minute, but each `/readyz` or `/healthz` request also triggers a call if the last result is older than 20 s, or 3 s after a failure (`encryptionconfig/config.go`) | Expect up to 3 calls per minute and API server. Watch the cost if your plugin forwards them to a paid service |
| `Decrypt` calls at start | The API server may perform thousands (Using a KMS provider) | With v2, one per different encrypted seed. The metric's help text says so too (`kmsv2/envelope.go`, `envelope/metrics/metrics.go`) | Thousands are typical for v1. Size a plugin for the documented number anyway |
| How long seeds stay in memory | Once cached, they can be used indefinitely without a call (Using a KMS provider) | Entries live for 24 hours and are removed when a later entry is stored (`kmsv2/cache.go`, `apimachinery/pkg/util/cache/expiring.go`) | A few more `Decrypt` calls per day. A disabled KEK can show its effect on older seeds within about a day, not only after a restart |
| One data key per what? | "DEK per API server" in the provider table, "a unique data key for each resource" and a call to the service on each read in the text below it (Encrypting Confidential Data at Rest). The KMS page says a new DEK per encryption | One seed per API server process and key ID, one DEK per write, no call on a read with a known seed (`aes_extended_nonce.go`) | The main text follows the KMS page |
| Objects that cannot be decrypted | The only recourse is to delete the entry from etcd (Encrypting Confidential Data at Rest). The API Concepts page describes unsafe deletion | Unsafe deletion through the API works by default since v1.37 (`handlers/delete.go`) | Use the API and its audit trail. Search for the key first |
| Key length for `aescbc` | 16, 24 or 32 bytes (Encrypting Confidential Data at Rest). The API reference says it has to be 32 | 16, 24 and 32 are accepted (`validation_encryption.go`) | Use 32 |
| Turning encryption on or off, or moving to KMS, with several API servers | Put the new provider first and change one API server after the other (Encrypting Confidential Data at Rest, Decrypt Confidential Data, Using a KMS provider) | A server with the old configuration cannot read what a changed one writes (`storage/value/transformer.go`, `encrypt/identity/identity.go`) | Add the new provider in second place on all servers first, as in the documented key rotation |
| Path in etcd | `/registry/...` on the encryption page, `/kubernetes.io/...` on the KMS page | The default prefix is `/registry` (`pkg/kubeapiserver/options/options.go`) | If `etcdctl` finds nothing, check the flag `--etcd-prefix` |

## Checklist

- [ ] I can name everyone who can read Secrets through the API, including those who can create pods
- [ ] `secrets` is encrypted at rest, and the first provider is not `identity`
- [ ] All API servers report the same configuration hash
- [ ] All stored objects are encrypted, not only new ones, and `identity` is removed
- [ ] The encryption key or KEK is not stored with the etcd backups, and a second copy exists
- [ ] Old keys are kept as long as backups need them
- [ ] A rotation was practised, with the four states A, B, C, D
- [ ] With KMS v2: there is an alert on the plugin, and everybody knows not to restart API servers during an outage
- [ ] No plain Secret manifest is in Git, also not in the history
- [ ] The private keys of Sealed Secrets or SOPS are backed up and restricted
- [ ] Each secret operator has the smallest possible rights, and its sync errors raise an alert
- [ ] For each credential I know the delay until all pods have a new value, and the overlap is longer
- [ ] The audit policy logs Secrets at level `Metadata`
- [ ] Where possible, a workload identity replaces the stored credential

## Try it yourself

You need a throwaway cluster that you can afford to break, with access to its control plane host.

1. **See the prefix.** Goal: connect configuration and stored bytes. Create a Secret without encryption, then turn encryption on, and create another. Observe both values in etcd. Then find out what an update that changes nothing does to the first one.
2. **Rotate a key and log every state.** Goal: feel why the order matters. Do a complete rotation and note after each step which key name new values carry and which values are readable. Then break the order on purpose, and observe what a single `get`, a `list` and a running controller report.
3. **Measure your own delay.** Goal: find the overlap that a password change needs. Choose one of the tools, change a value at the source, and record when the Secret, the file in each pod and the process change.
4. **Take the store away.** Goal: compare dependencies. With an operator that writes Secrets and with a CSI-mounted secret, stop the external store. Observe running pods, a restarted container and a new pod in both cases.

## Sources

Official documentation (kubernetes.io), read from the website source of 2026-12-27:

- Secrets: `/docs/concepts/configuration/secret/`
- Good practices for Kubernetes Secrets: `/docs/concepts/security/secrets-good-practices/`
- Encrypting Confidential Data at Rest: `/docs/tasks/administer-cluster/encrypt-data/`
- Decrypt Confidential Data that is Already Encrypted at Rest: `/docs/tasks/administer-cluster/decrypt-data/`
- Using a KMS provider for data encryption: `/docs/tasks/administer-cluster/kms-provider/`
- Compressing API Data at Rest: `/docs/tasks/administer-cluster/compress-data/`
- Migrate Kubernetes Objects Using Storage Version Migration: `/docs/tasks/manage-kubernetes-objects/storage-version-migration/`
- kube-apiserver Configuration (v1): `/docs/reference/config-api/apiserver-config.v1/`
- Kubernetes API Concepts, force deletion: `/docs/reference/using-api/api-concepts/`
- Kubernetes API health endpoints: `/docs/reference/using-api/health-checks/`
- Operating etcd clusters for Kubernetes: `/docs/tasks/administer-cluster/configure-upgrade-etcd/`
- Security Checklist: `/docs/concepts/security/security-checklist/`
- Auditing: `/docs/tasks/debug/debug-cluster/audit/`
- Swap memory management: `/docs/concepts/cluster-administration/swap-memory-management/`

Kubernetes Enhancement Proposals:

- KEP-3299 KMS v2 Improvements

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/apiserver/pkg/apis/apiserver/v1/types_encryption.go` and `defaults.go`, `staging/src/k8s.io/apiserver/pkg/apis/apiserver/validation/validation_encryption.go`
- `staging/src/k8s.io/apiserver/pkg/server/options/encryptionconfig/config.go`, `controller/controller.go` and `metrics/metrics.go` there, `staging/src/k8s.io/apiserver/pkg/server/options/etcd.go`
- `staging/src/k8s.io/apiserver/pkg/storage/value/transformer.go` and `metrics.go`
- `staging/src/k8s.io/apiserver/pkg/storage/value/encrypt/`: `aes/aes.go`, `aes/aes_extended_nonce.go`, `secretbox/secretbox.go`, `identity/identity.go`, `envelope/envelope.go` (v1), `envelope/kmsv2/envelope.go`, `cache.go`, `grpc_service.go`, `v2/api.proto`, `envelope/metrics/metrics.go`
- `staging/src/k8s.io/kms/apis/v2/api.proto` (the plugin API)
- `staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`, `watcher.go`, `corrupt_obj_deleter.go`, `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/delete.go`
- `pkg/controller/storageversionmigrator/`, `cmd/kubeadm/app/util/staticpod/utils.go` (probe settings), `staging/src/k8s.io/kubectl/pkg/describe/describe.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects, their documentation and source at the stated tags:

- the GitHub repository `external-secrets/external-secrets` at tag v3.0.0: `docs/introduction/stability-support.md`, `docs/guides/security-best-practices.md`, `docs/guides/threat-model.md`, `docs/guides/ownership-deletion-policy.md`, `docs/guides/migration-3.0.md`, `apis/externalsecrets/v1`, `pkg/controllers/externalsecret/externalsecret_controller.go`, `deploy/charts/external-secrets`
- the GitHub repository `kubernetes-sigs/secrets-store-csi-driver` at tag v1.6.2: `docs/book/src`, `pkg/secrets-store/nodeserver.go`, `charts/secrets-store-csi-driver`
- the GitHub repository `bitnami/sealed-secrets` at tag v0.41.2: `README.md`, `docs/developer/crypto.md`, `pkg/crypto/crypto.go`, `helm/sealed-secrets`
- the GitHub repository `getsops/sops` at tag v3.13.3, and its documentation in the GitHub repository `getsops/docs`, commit of 2026-12-23
- the GitHub repositories `hashicorp/vault-k8s` at tag v1.8.0, `hashicorp/vault-csi-provider` at tag v1.8.0, `hashicorp/vault-secrets-operator` at tag v1.6.2 (with `docs/threat-model`), `hashicorp/vault-helm` at tag v0.35.0
- the GitHub repository `stakater/Reloader` at tag v1.4.25: `README.md`
- HashiCorp developer documentation, read 2026-12-28: Vault Agent Injector and its annotations, Vault CSI provider, Vault Secrets Operator, Vault Agent templates, Kubernetes auth method (`developer.hashicorp.com/vault/docs`)
- Helm documentation, Advanced Helm Techniques (`helm.sh/docs/topics/advanced/`), Argo CD documentation, Secret Management (`argo-cd.readthedocs.io`), and Flux documentation, Manage Kubernetes secrets with SOPS (`fluxcd.io`), all read 2026-12-28

## Self-check questions

1. Your cluster encrypts Secrets with KMS v2. A user has `list` on Secrets in one namespace. What does the encryption change for this user?
2. You add a new key in first place on one of three API servers and restart it. What goes wrong, where, and which intermediate step was missing?
3. You removed the old key after a rotation, and everything works. Two weeks later you restore an etcd snapshot from last month. What happens?
4. KMS v2 has 20,000 encrypted Secrets and starts with a handful of calls. Where are the 20,000 data keys?
5. The key service has been down for ten minutes. Which operations on Secrets still work, and what must you not do?
6. Why does the API server stop writing after 3 minutes without a good `Status`, instead of continuing with a seed that works perfectly?
7. A colleague says: "We use Sealed Secrets, so we do not need encryption at rest." What do you answer?
8. The Secrets Store CSI Driver keeps values out of etcd. Name two things that become harder, and two readers that it does not stop.

> [!success]- Answers
> 1. Nothing. The API server decrypts for every authorized request, and `list` returns full objects. Encryption at rest protects the stored copy: etcd's files, disks and backups.
> 2. The changed server writes values that the two others cannot read. A `get` for such a Secret fails there, a `list` fails as a whole, and watches end with an error. The new key had to be in second place on all servers first.
> 3. The snapshot contains values that were encrypted with the old key. No API server can read them until you add the old key back as an additional key. Without a copy of the key they are lost.
> 4. They are not stored. Each one is derived from a seed and 32 random bytes that are stored with the object. Only the seed is encrypted by the key service, and all objects written by one API server process under one key ID share it.
> 5. Reads work on API servers that have the seeds in memory. Creating and updating fails since the third minute. Do not restart an API server: without the key service it cannot read any Secret at all.
> 6. So that a key rotation has a guaranteed end. After the waiting time, each server uses the new key or refuses to write. A server that continued with the old seed could rewrite all data with the old key and make the migration look successful.
> 7. Sealed Secrets protects the copy in Git. In the cluster, the controller creates ordinary Secrets, which are unencrypted in etcd by default. The private sealing keys are there as well, so an unencrypted backup also opens the repository.
> 8. Harder: every pod start needs the external store, and environment variables need the optional sync, which creates a Secret again. Privileged software on each node is a further cost. Not stopped: root on the node, and anyone who can create a pod with the right service account or run commands in the pod.

**Next:** [[09 - Image and Supply Chain Security]]
