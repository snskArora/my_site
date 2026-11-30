#argocd #patterns #secrets #multi-tenancy

# Secrets in GitOps

> [!abstract] What you will learn
> - Why "everything in Git" stops at secret values, and the three places a GitOps design can turn a secret into plaintext: an external store read on the destination cluster, a decryption key on the destination cluster, or Argo CD's own repo server.
> - Argo CD's official position at v3.6.3: it "strongly" recommends populating secrets on the destination cluster and "strongly" cautions against injecting them during manifest generation, and the reasons it gives.
> - The trade-offs of the common tools as patterns, not manuals: External Secrets Operator, Sealed Secrets, SOPS, and the Argo CD Vault Plugin.
> - Where plaintext exists in each design (Git, laptops, the repo server, Redis, the Argo CD API, etcd) and who can reach it.
> - How each design interacts with Argo CD: health checks, pruning, the UI's Secret masking, the source hydrator, hard refreshes and rotation.
> - How to handle Argo CD's own secrets (repository and cluster credentials) and the bootstrap order that avoids a chicken-and-egg problem.
> - Checklists and a decision table for choosing a design per secret, per tenant and per cluster.

## The problem

Asha's `cart` service needs a database password in `staging` and `prod`. Ravi's hubs need Git credentials for private repositories and, for a few clusters without cloud identity, static cluster tokens ([[01 - Cluster Management and Credentials]]). GitOps says the desired state lives in Git ([[04 - Git as the Source of Truth]]), and Git is the worst place for a secret value: history is permanent, clones are everywhere, and a Kubernetes Secret's `data` is only base64. The Kubernetes documentation adds that Secrets "are, by default, stored unencrypted in the API server's underlying data store (etcd)", and that "anyone who is authorized to create a Pod in a namespace can use that access to read any Secret in that namespace" (Kubernetes documentation, "Secrets").

So every GitOps design keeps something other than the value in Git, and turns it into a value somewhere else. The design question is *where*, because wherever plaintext appears is a new place to protect. This chapter keeps to that question. It does not teach any tool's installation or every option; it compares the patterns, their trust boundaries and how each behaves with Argo CD. Secrets are one topic among many in this book, so the depth is deliberately light.

## Architecture

```mermaid
flowchart LR
    subgraph G["Git"]
        R1["reference: ExternalSecret names a key in a store"]
        R2["ciphertext: SealedSecret or SOPS file"]
        R3["placeholder or ciphertext for a render-time plugin"]
    end
    subgraph A["Argo CD (hub)"]
        RS["repo server renders manifests"]
        RD[("Redis: manifest cache")]
        API["API server and UI"]
    end
    subgraph D["Destination cluster"]
        OP["operator: ESO, Sealed Secrets controller, CSI driver"]
        S["Kubernetes Secret (plaintext in etcd unless encrypted at rest)"]
        P["Pod"]
    end
    ST[("External store: Vault, cloud secrets manager")]
    R1 --> RS
    R2 --> RS
    R3 --> RS
    RS -->|"A and B: still a reference or ciphertext"| RD
    RS -->|"C: plaintext after injection"| RD
    RD --> API
    RS -->|"apply via controller"| OP
    OP -->|"A: fetch value"| ST
    OP -->|"A and B: write"| S
    RS -.->|"C: plugin fetches or decrypts"| ST
    S --> P
```

Three designs, named by where plaintext first appears:

- **A. Reference in Git, value from a store on the destination cluster.** Git holds a pointer (an `ExternalSecret` names a key in a secrets manager). An operator on the destination cluster fetches the value and writes a Kubernetes Secret. External Secrets Operator, the Vault Secrets Operator and the Kubernetes Secrets Store CSI Driver (a driver that mounts store values into Pods through the Container Storage Interface) work this way.
- **B. Ciphertext in Git, decrypted on the destination cluster.** Git holds encrypted data that only a key on the destination cluster can open. Sealed Secrets works this way; SOPS can, if something on the cluster decrypts it.
- **C. Ciphertext or placeholder in Git, decrypted or injected by Argo CD.** The repo server runs a plugin during manifest generation that fetches or decrypts values and writes them into the rendered manifests. The Argo CD Vault Plugin and SOPS-through-a-Config-Management-Plugin setups work this way ([[07 - Config Management Plugins]]).

### Argo CD's own guidance

The Argo CD documentation takes a clear side (`docs/operator-manual/secret-management.md` at v3.6.3): "There are two general ways to populate secrets when doing GitOps: on the destination cluster, or in Argo CD during manifest generation. We strongly recommend the former, as it is more secure and provides a better user experience." For destination-cluster designs (A and B) it gives two advantages: "Argo CD does not need to have access to the secrets, which reduces the risk of leaking them", and "Secret updates are decoupled from app sync operations".

For generation-based designs (C) it says "**We strongly caution against this style of secret management**" and gives three reasons: Argo CD "stores generated manifests in plaintext in its Redis cache"; secret updates become "coupled with app sync operations"; and the approach "is incompatible with the 'Rendered Manifests' pattern". It also says Argo CD "will continue to support generation-based secret management, but we will not prioritize new features or improvements that solely support this style". The page lists mitigations for teams already using plugins: network policies that keep everything except Argo CD away from Redis and the repo server, and running Argo CD on its own cluster.

"Plaintext" here means unencrypted: manifest cache values are JSON, gzip-compressed by default, and only the SSO (single sign-on) token entries in Redis are encrypted ([[07 - Redis and the Caching Layers]]).

## The four common tools as patterns

| | External Secrets Operator (A) | Sealed Secrets (B) | SOPS (B or C) | Argo CD Vault Plugin (C) |
|---|---|---|---|---|
| What is in Git | `ExternalSecret`: which key, from which store, into which Secret | `SealedSecret` with `encryptedData` | A YAML or JSON file whose values are encrypted and keys are clear | Manifests with `<placeholder>` values and an `avp.kubernetes.io/path` annotation |
| Where plaintext appears | The external store; the destination cluster's Secret | The person or CI (continuous integration) job that seals; the destination cluster's Secret | Whoever encrypts; whichever component decrypts | The external store; the repo server; Redis; anything rendered from the manifests |
| Key or credential held by | The operator on each destination cluster (ideally a cloud identity) | The controller on each destination cluster (its private key) | Whoever may decrypt: KMS (key management service) roles, or private keys for age or PGP (OpenPGP, the email encryption standard) | Argo CD's repo server |
| Rotation | Change the value in the store; the operator refreshes (default `refreshInterval` `1h0m0s`) | Re-seal with the new value and commit | Re-encrypt and commit | Change the value in the store, then a hard refresh in Argo CD |
| Argo CD health check built in | Yes (`resource_customizations/external-secrets.io/ExternalSecret`), plus a `refresh` action | Yes (`resource_customizations/bitnami.com/SealedSecret`) | Not applicable | Not applicable |
| Works with the source hydrator | Yes: the reference is committed, not the value | Yes: ciphertext is committed | Only if decryption happens on the cluster | No: the injected value would be committed ([[09 - The Source Hydrator]]) |
| Pinned for this chapter | v2.15.0 | v0.41.2 | v3.13.3 | v1.18.1 |

The sections below explain the rows that are not obvious.

### External Secrets Operator: a pointer and an operator

The External Secrets Operator (ESO) project describes its job plainly: "The controller fetches secrets from an external API and creates Kubernetes secrets. If the secret from the external API changes, the controller will reconcile the state in the cluster and update the secrets accordingly" (`docs/introduction/overview.md`, v2.15.0). A `SecretStore` (namespaced) or `ClusterSecretStore` (cluster-wide) says *how* to reach the store; an `ExternalSecret` says *what* to fetch: "The ExternalSecret specifies what to fetch, the SecretStore specifies how to access."

What matters for GitOps:

- **The trust boundary is the store's access policy, not Git.** An `ExternalSecret` in Git names a key; it is not secret. Whoever can create an `ExternalSecret` that references a store can read every key that store's credential can read, by writing it into a Secret in their namespace. ESO's own multi-tenancy guide says of a shared `ClusterSecretStore`: "Now all application developers have access to all the secrets", and "ESO does not provide a mechanic to limit access to certain keys per namespace" (`docs/guides/multi-tenancy.md`). Its alternative is a `SecretStore` per namespace, each with "its own *role* that limits access to a small set of keys", so that "access is actually managed by the external API". `ClusterSecretStore` can also be limited to namespaces with `conditions` and a `namespaceSelector` (`docs/guides/security-best-practices.md`).
- **The operator is powerful.** "It will create/read/update secrets in all namespaces and has access to secrets stored in some external API" (`overview.md`, "Access Control").
- **Ownership.** With the default `creationPolicy: Owner`, ESO "creates secret and sets the `ownerReference` field on the Secret", and refuses to take over an existing Secret it does not own (`docs/guides/ownership-deletion-policy.md`). For Argo CD, the generated Secret is a child of the tracked `ExternalSecret`, not a tracked resource of its own: it shows in the resource tree and is never pruned by Argo CD directly ([[04 - Resource Tracking]]).
- **Health and refresh in Argo CD.** The built-in health check marks an `ExternalSecret` `Degraded` when its `Ready` condition is `False`, `Healthy` when it is `True`, and `Progressing` ("Waiting for ExternalSecret") otherwise. The built-in `refresh` action sets a `force-sync` annotation to the current time, and is disabled when `refreshInterval` is zero and `refreshPolicy` is not `OnChange` ([[10 - Resource Actions]]).

### Sealed Secrets: ciphertext only one cluster can open

Sealed Secrets has "a cluster-side controller / operator" and "a client-side utility: `kubeseal`", which "uses asymmetric crypto to encrypt secrets that only the controller can decrypt" (`README.md`, v0.41.2). A `SealedSecret` is a "recipe for creating a secret"; once committed, it is safe to share: "SealedSecrets are from the POV of an end user a 'write only' device."

What matters for GitOps:

- **Scopes stop copy-and-rename attacks.** By default (`strict`) "the secret must be sealed with exactly the same *name* and *namespace*", because both are part of the encrypted data. `namespace-wide` and `cluster-wide` relax that. A tenant who copies another namespace's `SealedSecret` into their own namespace cannot get it decrypted under `strict` scope.
- **One key per cluster.** The private key lives only in the controller's namespace: "the private keys are only stored in the Secret managed by the controller (unless you have some other backup of your k8s objects)". So a `SealedSecret` is sealed for one cluster's certificate. Deploying the same `SealedSecret` to `staging` and `prod` requires both controllers to share a key (the README points to bringing your own certificates, which it calls "a workaround"), which turns one leaked key into a leak for every cluster sharing it. The fleet alternative is one sealed file per cluster.
- **Losing the key loses every secret.** Without the key or a backup, "you will need to regenerate new passwords for everything". Back up the sealing keys, and refresh the backup after renewals: keys "are automatically renewed every 30 days", old keys are kept, and a backup taken before a renewal cannot open secrets sealed after it.
- **Key renewal is not secret rotation.** "SealedSecret key renewal and re-encryption features are **not a substitute** for periodical rotation of your actual secret values." If a sealing key leaks, every `SealedSecret` sealed with it, in every Git clone, is compromised forever.
- **Ownership.** The controller sets an `ownerReference` from the Secret to the `SealedSecret` unless told not to, so Argo CD again sees the Secret as a child. The built-in health check reports `Healthy` or `Degraded` from the `Synced` condition, and `Progressing` ("Waiting for Sealed Secret to be decrypted") until `status.observedGeneration` matches the object's generation.

### SOPS: encrypted files, decrypted somewhere

SOPS "is an editor of encrypted files that supports YAML, JSON, ENV, INI and BINARY formats and encrypts with AWS KMS, GCP KMS, Azure Key Vault, HuaweiCloud KMS, age, and PGP" (getsops.io docs). By default it "encrypts all the values of a YAML, JSON, ENV, or INI file and leaves the keys in cleartext", so diffs and reviews still show *which* keys changed. Each file has its own data key, encrypted for every master key allowed to open it, and access becomes a question of who may use those master keys; the SOPS security notes describe KMS as shifting key distribution "into an access control problem".

SOPS is a format and a tool, not a Kubernetes controller, and Argo CD has no built-in SOPS support (Flux's Kustomize controller does, [[08 - The GitOps Tool Landscape]]). So the pattern depends entirely on *who* decrypts:

- **On the destination cluster** (design B), by an operator that holds a decryption identity. The trust boundary is the same as Sealed Secrets, with the key in a KMS instead of a cluster Secret.
- **In the repo server** (design C), through a Config Management Plugin or a Helm plugin. Then every caution in Argo CD's guidance applies: decrypted values sit in the manifest cache in Redis, and the repo server's identity can decrypt every file encrypted for it.
- **In CI**, before Argo CD sees anything. That puts plaintext into whatever CI writes, which is usually Git; it defeats the purpose.

### Argo CD Vault Plugin: injection at render time

The Argo CD Vault Plugin (AVP) is "An Argo CD plugin to retrieve secrets from various Secret Management tools ... and inject them into Kubernetes resources", and it says it "can be used not just for secrets but also for deployments, configMaps or any other Kubernetes resource" (`README.md`, v1.18.1). Manifests carry `<placeholder>` values; the plugin replaces them with values from the path in the `avp.kubernetes.io/path` annotation and writes the result to standard output for Argo CD (`docs/howitworks.md`). Its latest release tag, v1.18.1, points at a commit dated 2024-06-06.

AVP's own security section repeats Argo CD's warning: manifests "and the secrets they contain, are cached in the Redis instance used by Argo CD", and "are also accessible to anyone with direct access to the repo-server" (`docs/installation.md`, "Security considerations"). Three consequences follow from how it works:

- **Masking stops at kind Secret.** Argo CD's API replaces the values of a Secret's `data` with `+` characters before returning manifests, diffs or live objects (`HideSecretData` in `gitops-engine/pkg/diff/diff.go`, called from `server/application/application.go` and `controller/appcontroller.go` only when the kind is `Secret` in the core group). A value injected into a ConfigMap, an environment variable in a Deployment, or a custom resource is shown in the UI's desired state to anyone with `applications, get` on that Application.
- **The plugin's credential reads whatever a manifest asks for.** Any Application rendered by the plugin can name any path that credential can read. AVP's configuration docs describe per-team credentials, "one Kubernetes secret with AVP configuration for each backend", as the way to separate tenants (`docs/config.md`); without it, a tenant can render another tenant's secret into its own ConfigMap and read it in the UI.
- **Rotation needs a hard refresh.** "If you want to load in a new value from your Secret Manager without making any new code changes you must use the Hard-Refresh concept in Argo CD" (`docs/usage.md`), because the manifest cache is keyed by commit, not by secret version ([[01 - Refresh, Hard Refresh and Sync]]).

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha (`shop` developer) | Writes `ExternalSecret` or `SealedSecret` objects for `cart` | Secrets of the `shop` tenant | Other tenants' keys in the store; reading Secrets outside `shop` |
| Ravi (platform admin) | Runs ESO and Sealed Secrets, owns stores, Argo CD's own credentials | The secret platform | Day-to-day values of tenant secrets |
| Secret administrator | Owns the external store's access policies | Which identity reads which key | Kubernetes or Argo CD configuration |
| Argo CD repo server | Renders manifests | Rendering references and ciphertext | Holding store credentials or decryption keys (design C breaks this) |
| Argo CD controller | Applies objects | Applying `ExternalSecret` and `SealedSecret` objects | Reading secret values; with a cluster-admin credential its cluster cache can still list Secrets ([[06 - The Cluster Cache]]) |
| Destination operators | Fetch or decrypt values | Writing the Secret into the right namespace | Being reachable from tenants' pods (network policy) |
| Mallory | A tenant member, or anyone who reads Git, Redis or a backup | Nothing | Everything |

The boundaries:

1. **Git readers to values.** In designs A and B, reading Git yields references or ciphertext. A Git leak is harmless for A, and harmless for B as long as the destination keys are safe.
2. **Store policy to tenant.** In design A, a tenant reads exactly what its store credential reads. One `SecretStore` per tenant namespace with a store-side role per tenant is the boundary; a shared `ClusterSecretStore` without conditions has none.
3. **Namespace to Secret.** Wherever the Secret lands, anyone who can create a Pod in that namespace can read it. In Argo CD terms, a project that may deploy workloads into a namespace may read every Secret there ([[03 - Platform-Team Multi-Tenancy]]). Put secrets only in the namespaces of the tenant that owns them.
4. **Argo CD to plaintext.** Designs A and B keep plaintext out of the repo server, Redis and the API. Design C moves it in, behind Redis access, repo server access and `applications, get`.
5. **Destination keys to the fleet.** A Sealed Secrets key or an ESO identity should be per cluster. Sharing one across clusters merges their blast radius ([[04 - Fleet Management Across Many Clusters]]).

## Request and data flow

### Design A: a database password for `cart`

```mermaid
sequenceDiagram
    participant A as "Asha"
    participant G as "shop-deploy (Git)"
    participant C as "Argo CD controller"
    participant E as "ESO on prod"
    participant V as "secrets manager"
    participant K as "prod: namespace shop"
    A->>G: "commit ExternalSecret cart-db (key shop/prod/cart-db)"
    C->>K: "apply ExternalSecret (no value involved)"
    E->>V: "read shop/prod/cart-db with role shop-prod"
    V-->>E: "value (role allows shop/prod/* only)"
    E->>K: "create Secret cart-db, ownerReference to ExternalSecret"
    Note over C,K: "Argo CD shows the ExternalSecret Healthy once Ready is True"
    V-->>E: "value rotated in the store"
    E->>K: "update Secret at the next refresh (default 1h)"
```

Rotation never touches Git or Argo CD. Whether a running Pod sees the new value is a Kubernetes question: the Kubernetes Secrets page describes automatic, eventually consistent updates for Secrets mounted as volumes, except `subPath` mounts, so plan restarts for Pods that read the Secret as environment variables.

### Design C: the same password through a plugin

The repo server fetches the value with the plugin's credential, renders it into the Secret, caches the rendered manifests in Redis, and the controller applies them. A rotation in the store changes nothing until someone hard-refreshes the Application, and the next sync applies the new value together with whatever else changed in Git since the last sync: the coupling Argo CD's guidance warns about.

### Argo CD's own secrets and the bootstrap order

Argo CD reads credentials from labelled Secrets in its namespace: repositories and credential templates ([[08 - Private Repositories and Credential Templates]]), clusters ([[01 - Cluster Management and Credentials]]), and SSO client secrets referenced from `argocd-cm`, which must carry `app.kubernetes.io/part-of: argocd` if they are not in `argocd-secret` (`docs/operator-manual/user-management/index.md`; [[09 - Configuration Surfaces]]). ESO can produce all of these from a template that sets the required labels, as the example shows.

That creates an ordering problem: ESO is itself an add-on Argo CD installs, and Argo CD needs a Git credential to read the repository that installs ESO. The order that works:

1. Create the one credential the root repository needs out of band, as part of installing Argo CD ([[02 - App of Apps and Cluster Bootstrapping]]).
2. The root installs ESO and its stores (an earlier sync wave than anything that uses them).
3. Every other Argo CD credential and every tenant secret comes from `ExternalSecret` objects in Git.
4. Optionally, replace the bootstrap credential with an `ExternalSecret`-managed one, and keep the bootstrap step documented for disaster recovery ([[05 - Argo CD Disaster Recovery and Backups]]).

## Where decisions live

| Decision | Lives in | Mechanism | Owner |
|---|---|---|---|
| Which design a secret uses | Platform standard, per secret class | A for most; B where no store exists; C only for legacy | Platform |
| Which keys a tenant may read | The external store's policies | One role per tenant and environment, one `SecretStore` per tenant namespace | Secret administrator |
| Which namespaces may use a cluster-wide store | `ClusterSecretStore` `conditions` | `namespaceSelector` or a namespace list | Platform |
| Which Secret a value lands in | The `ExternalSecret` or `SealedSecret` in Git | Target name and namespace; `strict` sealing scope | Tenant, reviewed |
| When a value changes | The store (A), a commit (B), a hard refresh plus sync (C) | `refreshInterval`, re-seal, hard refresh | Secret owner |
| Who can see a value inside Kubernetes | Kubernetes RBAC (role-based access control) and who can create Pods in the namespace | Namespace per tenant | Platform |
| Who can see a value through Argo CD | Nobody in A and B; `applications, get` plus Redis and repo server access in C | `HideSecretData` covers kind Secret only | Platform |
| Where the sealing key or store identity lives | Each destination cluster | Per-cluster key or cloud identity | Platform |

## Example

Two objects from Ravi's platform. First, the `cart` database password for `prod`, written by Asha in `shop-deploy/apps/cart/envs/prod/`. The store is a namespaced `SecretStore` in `shop`, rendered by the platform's tenant bundle, that uses a cloud identity limited to `shop/prod/*`:

```yaml
# not-validated: External Secrets Operator v2.15.0 resources, not Argo CD CRDs
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: shop-prod
  namespace: shop
spec:
  provider:
    aws:
      service: SecretsManager
      region: eu-west-1
      auth:
        jwt:
          serviceAccountRef:
            name: eso-shop-prod
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: cart-db
  namespace: shop
spec:
  refreshInterval: 1h0m0s
  secretStoreRef:
    name: shop-prod
    kind: SecretStore
  target:
    name: cart-db
    creationPolicy: Owner
  data:
    - secretKey: password
      remoteRef:
        key: shop/prod/cart-db
        property: password
```

The ServiceAccount `eso-shop-prod` carries the cloud role annotation; the role, defined by the secret administrator, may read only `shop/prod/*`. The `SecretStore` is platform-owned: add the `SecretStore` kind to project `shop`'s `namespaceResourceBlacklist`, next to the quota and network policy kinds in [[03 - Platform-Team Multi-Tenancy]], so Asha can choose keys but not the credential that reads them.

Second, an Argo CD repository credential on the `argocd-prod` hub, produced by ESO with the labels Argo CD needs. The template engine fills `password` from the store, and the label makes Argo CD treat the generated Secret as a repository:

```yaml
# not-validated: External Secrets Operator v2.15.0 resource, not an Argo CD CRD
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: repo-platform-addons
  namespace: argocd
spec:
  refreshInterval: 1h0m0s
  secretStoreRef:
    name: argocd-platform
    kind: SecretStore
  target:
    name: repo-platform-addons
    creationPolicy: Owner
    template:
      engineVersion: v2
      metadata:
        labels:
          argocd.argoproj.io/secret-type: repository
      data:
        type: git
        url: https://git.example.com/platform/platform-addons.git
        username: argocd-prod
        password: '{{ .token }}'
  data:
    - secretKey: token
      remoteRef:
        key: platform/argocd-prod/git-read-token
        property: token
```

If this file is rendered by Helm, the `{{ .token }}` must be escaped so Helm does not evaluate it first. The same shape, with `argocd.argoproj.io/secret-type: cluster` and a `config` built from a stored token, produces the few cluster Secrets that cannot use cloud identity ([[04 - Fleet Management Across Many Clusters]]).

> [!info] Built from
> `external-secrets/external-secrets` v2.15.0: `docs/introduction/overview.md`, `docs/provider/aws-access.md` (`auth.jwt.serviceAccountRef`), `docs/guides/templating.md`, `docs/guides/ownership-deletion-policy.md`, `docs/snippets/basic-external-secret.yaml`, and the field names in `apis/externalsecrets/v1/externalsecret_types.go`. `argo-cd` `docs/operator-manual/declarative-setup.md` ("Repositories") for the repository Secret keys at v3.6.3. These are not Argo CD resources, so this book's checker does not validate them against a schema. Key paths, region and names are illustrative.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A secret value is in Git history | Plain Secret committed, or a design-C plugin's output committed by the source hydrator | Rotate the value first (history is permanent), then move to design A or B |
| A tenant read another tenant's secret | Shared `ClusterSecretStore` without conditions, or one store role for all tenants | One `SecretStore` and one store-side role per tenant namespace; `conditions` on cluster stores |
| A tenant read a secret through the Argo CD UI | Design C injected a value into a ConfigMap or custom resource; masking only covers kind Secret | Move to design A; meanwhile restrict `applications, get` |
| Values readable from Redis after a pod compromise | Design C caches rendered values in Redis | Network policies around Redis and the repo server, Redis password, Argo CD on its own cluster, or design A |
| A rotated value did not reach pods | Design C without hard refresh, or pods read the Secret as environment variables | Hard refresh and sync (C); restart pods or mount as files |
| `ExternalSecret` stays `Progressing` or `Degraded` | Store unreachable, identity lacks permission, key missing | Read the `Ready` condition message on the `ExternalSecret` |
| All `SealedSecret` objects fail after a cluster rebuild | New controller generated new keys; old private keys were not restored | Restore the key backup before starting the controller; re-seal if no backup exists |
| A `SealedSecret` copied to another namespace never decrypts | `strict` scope binds name and namespace | Seal for the target namespace; relax scope only on purpose |
| ESO refuses to create a Secret | A Secret of that name already exists and is not owned by ESO (`creationPolicy: Owner`) | Delete or rename the old Secret, or choose a different policy deliberately |
| Argo CD cannot read its own repository after enabling ESO for credentials | ESO installed by an Application that needs the credential ESO produces | Bootstrap credential out of band; ESO earlier in the sync order |
| An SSO client secret from ESO is ignored | Generated Secret lacks `app.kubernetes.io/part-of: argocd` | Add the label in the `ExternalSecret` template |

## Implementation checklist

- [ ] A written standard says which design each class of secret uses: A by default, B where no external store exists, C only for documented legacy cases with a migration date.
- [ ] No plaintext Secret is committed anywhere; a secret scanner runs on every repository.
- [ ] ESO stores are per tenant namespace (or `ClusterSecretStore` with `conditions`), each with a store-side role limited to that tenant's keys, using cloud identity rather than static store credentials.
- [ ] Stores and their ServiceAccounts are platform-owned; tenant AppProjects deny `SecretStore` and `ClusterSecretStore`.
- [ ] Sealed Secrets keys are per cluster, backed up after each renewal, and the backup is stored outside the cluster with access as narrow as the keys deserve.
- [ ] SOPS files are decrypted on the destination cluster, not in the repo server; `.sops.yaml` creation rules give each environment its own master key.
- [ ] If design C remains: per-tenant plugin credentials, network policies on Redis and the repo server, Redis authentication, Argo CD on its own cluster, and no source hydrator for those Applications.
- [ ] Argo CD's own credentials (repositories, clusters, SSO) come from `ExternalSecret` objects with the required labels, except one documented bootstrap credential.
- [ ] Encryption at rest for Secrets is enabled on every cluster, the first step the Kubernetes Secrets page lists for using Secrets safely.
- [ ] Rotation is tested end to end: change the value at the source, confirm the Secret changes, confirm the workload picks it up.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| No secret values in Git | Secret scanner over full history of every deployment repository | Boundary 1: history is permanent |
| Tenants cannot read each other's keys | For each tenant, list the store role's allowed paths; try an `ExternalSecret` for another tenant's key in a test namespace | Boundary 2 |
| Tenants cannot change store credentials | `kubectl auth can-i create secretstores.external-secrets.io -n shop --as <tenant user>`; AppProject resource deny list | Boundary 2 |
| Secrets live only in their tenant's namespace | List Secrets per namespace; compare with tenant ownership | Boundary 3: Pod creation reads every Secret in a namespace |
| No render-time injection, or it is contained | Search CMP configuration and Applications for secret plugins; check Redis and repo server network policies and Redis authentication | Boundary 4 |
| Sealing keys and store identities are per cluster | Compare sealing certificates across clusters; list cloud roles per cluster | Boundary 5 |
| Sealing key backups exist and are protected | Backup location, its access list, date of last renewal versus last backup | A lost key forces regenerating every secret; a leaked one exposes every sealed file |
| Argo CD's controller cannot read more than it needs | Controller credential's permissions on Secrets; `resource.respectRBAC` | The cluster cache lists whatever the credential allows ([[06 - The Cluster Cache]]) |

The repo server side of design C is analysed as an attack surface in [[04 - Threat Model - Repo Server and Manifest Generation]].

## When to use each design

| Situation | Use | Why |
|---|---|---|
| An external secrets manager exists (cloud provider, Vault) | A: External Secrets Operator or a vendor operator | Argo CD never sees values; rotation without commits; store policy is the boundary |
| No external store, small number of clusters | B: Sealed Secrets, one sealed file per cluster | Self-contained; ciphertext is safe in Git; per-cluster keys |
| Teams already encrypt files with SOPS and a KMS | B: SOPS decrypted on the destination cluster | Keeps the file workflow; KMS access is the boundary |
| Values must be readable by humans in review, encrypted at rest | SOPS (keys in clear, values encrypted) | Reviewable diffs; decrypt on the cluster |
| Pods should read secrets as files without Kubernetes Secrets in some cases | Secrets Store CSI Driver (named by Argo CD's guidance as a destination-side example) | Value mounted from the store at Pod start |
| Existing AVP or SOPS-in-CMP estate | C, contained, with a migration plan | Argo CD supports it but "will not prioritize" it |
| Rendered-manifest workflows (source hydrator, **Beta**) | A or B only | C would commit plaintext |
| Argo CD's own credentials | A with templates and labels, one bootstrap credential | Same model as workloads; no secrets in the bootstrap repository |

## Sources

- `argo-cd` `docs/operator-manual/secret-management.md` at v3.6.3
- `argo-cd` `resource_customizations/external-secrets.io/ExternalSecret/health.lua`, `actions/discovery.lua`, `actions/refresh/action.lua`, and `resource_customizations/bitnami.com/SealedSecret/health.lua` at v3.6.3
- `argo-cd` `gitops-engine/pkg/diff/diff.go` (`HideSecretData`), `server/application/application.go` and `controller/appcontroller.go` (callers, kind Secret only) at v3.6.3
- `argo-cd` `docs/operator-manual/user-management/index.md` (`app.kubernetes.io/part-of: argocd` for referenced Secrets) and `docs/operator-manual/declarative-setup.md` ("Repositories") at v3.6.3
- External Secrets Operator v2.15.0 (`external-secrets/external-secrets`, commit `b872cf4b508f98af6dd9f2ced39c183438ce8f0d`): `docs/introduction/overview.md`, `docs/guides/multi-tenancy.md`, `docs/guides/security-best-practices.md`, `docs/guides/ownership-deletion-policy.md`, `docs/provider/aws-access.md`, `apis/externalsecrets/v1/externalsecret_types.go` (`RefreshInterval` default), read 2026-11-30
- Sealed Secrets v0.41.2 (`bitnami-labs/sealed-secrets`, commit `51799eb6dd970239e356c1ccffd354fe74408700`): `README.md` (Overview, Scopes, Secret Rotation, SealedSecrets as templates, FAQ), read 2026-11-30
- SOPS v3.13.3 (`getsops/sops`): `README.rst`; SOPS documentation (`getsops/docs`, commit `b2aae9d6dec115d384e96bdf8b1d09fe5ec73bb3`, published at https://getsops.io/docs/): `content/en/docs/_index.md`, `usage/common-operations/_index.md` ("Encrypting only parts of a file"), `security/_index.md`, read 2026-11-30
- Argo CD Vault Plugin v1.18.1 (`argoproj-labs/argocd-vault-plugin`, commit `fc452cdd8d4727b412ce3de61ee0416efd75050d`, dated 2024-06-06): `README.md`, `docs/howitworks.md`, `docs/installation.md` ("Security considerations"), `docs/usage.md` ("Refreshing values from Secrets Managers"), `docs/config.md`, read 2026-11-30
- Kubernetes documentation, "Secrets": https://kubernetes.io/docs/concepts/configuration/secret/ (read 2026-11-30)
- Kubernetes documentation, "Good practices for Kubernetes Secrets": https://kubernetes.io/docs/concepts/security/secrets-good-practices/ (read 2026-11-30)

## Key takeaways

- Every GitOps secrets design keeps something other than the value in Git. The real choice is where plaintext first appears: an operator on the destination cluster (A), a decryption key on the destination cluster (B), or Argo CD's repo server (C).
- Argo CD strongly recommends A or B and strongly cautions against C, because C puts values in Redis and the repo server, couples rotation to syncs, and cannot work with rendered manifests.
- With External Secrets Operator, the boundary is the external store's access policy: one store and one role per tenant, never a shared unconditioned cluster store.
- With Sealed Secrets, the boundary is a per-cluster private key: `strict` scope, one sealed file per cluster, backed-up keys, and real value rotation on top of key renewal.
- SOPS is only as safe as the component that decrypts it; decrypt on the destination cluster.
- Argo CD masks only kind Secret. Values injected anywhere else are visible to anyone who can view the Application.
- Argo CD's own credentials follow the same pattern, with one documented bootstrap credential.

## Common misconceptions

- **"Base64 in a Secret is encryption."** It is encoding. Secrets are also unencrypted in etcd unless encryption at rest is configured.
- **"An ExternalSecret in Git is sensitive."** It is a pointer. What matters is what the store credential behind it may read.
- **"Sealed Secrets key renewal rotates my secrets."** It adds a new sealing key; old ones stay, and values are unchanged until you re-seal new values.
- **"Argo CD hides secrets in the UI."** It masks the `data` of kind Secret. A secret rendered into a ConfigMap or a Deployment is shown.
- **"Secrets on the destination cluster are invisible to Argo CD."** Argo CD does not need them, but a cluster-admin controller credential can still list them into its cache.
- **"The Vault Plugin keeps secrets out of Argo CD."** It puts them into Argo CD: the repo server renders them and Redis caches them.

## Self-check questions

1. Name the three places a GitOps design can first produce plaintext, and one tool for each.
2. Give the three reasons Argo CD's documentation gives for cautioning against generation-based secret management.
3. Why does a shared `ClusterSecretStore` without conditions give every tenant every secret, even if each tenant writes only its own `ExternalSecret` objects?
4. A `SealedSecret` sealed for `staging` is copied into the `prod` repository directory. What happens, and why?
5. With AVP, a value is injected into a ConfigMap. Who can read it, and where?
6. Why can rotation in design A happen without any Git commit or Argo CD sync, while design C needs a hard refresh?
7. Why must Argo CD's first repository credential be created out of band when ESO produces all others?

> [!success]- Answers
> 1. On the destination cluster from an external store (External Secrets Operator); on the destination cluster with a local key (Sealed Secrets, or SOPS decrypted by an in-cluster operator); in Argo CD's repo server at render time (Argo CD Vault Plugin, SOPS through a Config Management Plugin).
> 2. Argo CD needs access to the secrets and stores generated manifests in plaintext in Redis; secret updates are coupled with sync operations; the approach is incompatible with the rendered-manifests pattern.
> 3. The `ExternalSecret` only names a key; the store's credential does the reading. If every namespace may use one store whose credential reads every key, any tenant can name any key and have it written into a Secret in its own namespace. ESO itself says it does not limit keys per namespace.
> 4. It never decrypts: `prod`'s controller has a different private key than `staging`'s, and with `strict` scope the name and namespace are bound into the ciphertext too. It must be sealed with `prod`'s certificate.
> 5. Anyone with `applications, get` on that Application sees it in the desired state in the UI and API, because `HideSecretData` is applied only to kind Secret. Anyone who can reach Redis or the repo server can read it there as well.
> 6. In A, the operator on the cluster re-reads the store on its refresh interval and updates the Secret; Git holds only the reference, which did not change. In C, the value is part of the rendered manifests, which are cached by commit; only a hard refresh re-runs the plugin, and a sync then applies it.
> 7. ESO is installed by an Application that Argo CD can only render after reading the repository, so the credential for that repository cannot come from ESO. One credential is created at install time and documented for disaster recovery.

## Exercises

1. Read `secret-management.md` at v3.6.3 and list every claim it makes. For each, say which design in this chapter it applies to and whether your own setup is affected.
2. Read `HideSecretData` in `gitops-engine/pkg/diff/diff.go` and its callers in `server/application/application.go`. Write down exactly which fields are masked and which objects are not touched.
3. Design the store layout for three tenants and two environments in External Secrets Operator: stores, ServiceAccounts, store-side roles and AppProject denies. Test it against self-check question 3.
4. Write the Sealed Secrets key backup and restore runbook for a fleet of five clusters, including what happens after a renewal and how you detect a stale backup.
5. You inherit 200 Applications using the Vault Plugin. Plan the migration to External Secrets Operator in waves, and list what must change in the manifests, the stores and the AppProjects.

## What changed in your mental model?

Before: secrets in GitOps is a tool choice, and any tool that keeps plaintext out of Git is good enough. After: the question is where plaintext first appears and who can reach that place. Keeping values out of Git is the minimum; keeping them out of Argo CD's repo server, Redis and UI is what Argo CD itself recommends. With an external store, the store's access policy is the tenant boundary; with encrypted files, the per-cluster key is. Argo CD's own credentials follow the same rules, apart from one bootstrap credential.

## Can you explain this to a teammate?

A teammate proposes the Vault Plugin "because it needs no extra operator and works with any resource". In two minutes, explain what that means for Redis, the repo server and the UI, how rotation works with it, and why Argo CD's documentation recommends an operator on the destination cluster instead.

## Red-team this design

> Ravi's platform uses one `ClusterSecretStore` backed by a Vault token with read access to all of `secret/*`, available to every namespace. Teams write their own `ExternalSecret` objects. For clusters without a store, one Sealed Secrets key is shared across all twelve clusters "so we only seal once"; the key was exported once two years ago and lives in a shared drive. Some legacy Applications still use the Vault Plugin with the same Vault token, and the source hydrator was recently enabled for all Applications. Argo CD's repository credentials are plain Secrets in the `platform-bootstrap` repository, base64-encoded.

What can go wrong?

> [!success]- Discussion
> - **One unconditioned cluster store with an all-access token:** any tenant reads any secret by writing an `ExternalSecret`. One store and one store-side role per tenant namespace.
> - **Shared Sealed Secrets key:** one leak exposes every sealed file for all twelve clusters, in every Git clone, forever. Per-cluster keys.
> - **Two-year-old key export in a shared drive:** it cannot open anything sealed after the renewals since then, so it fails as a backup, yet it still opens every older file, so it is a liability. Current, protected backups after each renewal.
> - **Vault Plugin with the same broad token:** any Application it renders can pull any path, values land in Redis and, outside kind Secret, in the UI.
> - **Source hydrator plus the Vault Plugin:** the hydrator commits rendered output, so injected values are now in Git history. Rotate those values, and keep design-C Applications away from the hydrator.
> - **Repository credentials base64 in Git:** anyone who can read `platform-bootstrap` has Argo CD's Git credentials. Produce them with `ExternalSecret` objects and one documented bootstrap credential.
> - **Fix:** the design in this chapter: A by default, per-tenant store roles, per-cluster keys with backups, no render-time injection, labelled ESO-produced Argo CD credentials.

## Common interview and system-design question

*"How do you manage secrets for 30 teams deploying with Argo CD to several clusters?"* A strong answer starts from Argo CD's own guidance: populate secrets on the destination cluster, not during manifest generation. It proposes an external secrets manager with External Secrets Operator, one `SecretStore` and one store-side role per tenant namespace, platform-owned stores denied to tenant projects, and cloud identity instead of store tokens. It mentions Sealed Secrets or SOPS decrypted on the cluster where no store exists, with per-cluster keys and backups. Strong candidates explain why render-time injection puts values in Redis and the UI, that Argo CD masks only kind Secret, that anyone who can create Pods in a namespace can read its Secrets, how rotation works in each design, and how Argo CD's own credentials are bootstrapped.

## What to build next

Inventory every secret your Argo CD platform uses and classify it as design A, B or C, then pick the first design-C Application to migrate. Next, read [[06 - End-to-End Delivery with the Argo Projects]], which puts all the Argo projects into one delivery pipeline, and later [[04 - Threat Model - Repo Server and Manifest Generation]] for what an attacker does with secrets in the render path.

**Next:** [[06 - End-to-End Delivery with the Argo Projects]]
