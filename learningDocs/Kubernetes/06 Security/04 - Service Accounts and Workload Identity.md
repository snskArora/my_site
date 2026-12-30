#kubernetes #security

# Service Accounts and Workload Identity

> [!abstract] What you will learn
> - What a ServiceAccount is, and why it is only a name until something issues a token for it.
> - How a pod gets its token: the admission plugin, the kubelet, the TokenRequest API and the projected volume, step by step.
> - Every claim inside a bound token, and which checks the API server makes that an outside verifier cannot make.
> - The complete lifetime arithmetic: requested expiry, the extension to one year, the kubelet's refresh point, and what happens after a pod is deleted.
> - How an external system validates a cluster token through issuer discovery and a key set, and how to rotate the signing key without breaking it.
> - What remains of the old Secret-based tokens, and how the control plane removes unused ones.
> - How image pulls, pod certificates, trust bundles, cloud identity systems and SPIFFE build on the same identity.

## Summary

A person proves who they are with a certificate or a token from a company login. A pod needs an identity too, and nobody is there to log it in. A **ServiceAccount** is that identity. It is a small namespaced object, and every Pod names exactly one (mirror pods, the API copies of static pods, name none).

The object holds no password. The credential is a **token**: a short text, signed by the API server, that says "the bearer is the ServiceAccount `web` in the namespace `shop`, running in this Pod, for this audience, until this time". Its format is JWT (JSON Web Token): three base64url parts (header, claims, signature) joined by dots. A **claim** is one named statement inside it.

Five facts carry most of this file:

1. **Tokens are bound.** A token names the Pod it was issued for. When that Pod is gone, the API server rejects the token, whatever its expiry says.
2. **The kubelet fetches and renews tokens; the application must read the file again.** Nothing pushes a new token into a running process.
3. **The default token is valid for much longer than it looks.** The kubelet replaces it after about 48 minutes. The copy it replaces stays valid for up to 365 days, unless you change an API server flag or the Pod goes away.
4. **Anyone with the public keys can verify the signature.** The API server publishes those keys, so a cloud or your own service can trust cluster identities without storing a secret. This is *workload identity federation*.
5. **An outside verifier sees only the signature and the dates.** It does not know that the Pod was deleted. For other systems, a short lifetime is the only revocation.

This file describes Kubernetes v1.38.0. How the API server combines this with other login methods is in [[02 - Authentication]]. What an identity may do is in [[03 - Authorization and RBAC]].

## The ServiceAccount object

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: web
  namespace: shop
automountServiceAccountToken: false
imagePullSecrets:
  - name: registry-credentials
```

A ServiceAccount has no `spec` and no `status`. Apart from its metadata, it has three fields:

| Field | Meaning |
|---|---|
| `automountServiceAccountToken` | Whether pods get a token for the API server without asking. Unset means yes. The Pod's own field wins |
| `imagePullSecrets` | Pull Secrets copied into new Pods that list none themselves |
| `secrets` | A historical list. It marks auto-generated legacy tokens, and it limits mountable Secrets if the deprecated annotation `kubernetes.io/enforce-mountable-secrets` is `"true"` (deprecated since v1.32; the documentation says to use separate namespaces instead) |

### The names it produces

Authentication turns a token for this object into an ordinary user:

| Part | Value |
|---|---|
| Username | `system:serviceaccount:shop:web` |
| Groups | `system:serviceaccounts`, `system:serviceaccounts:shop`, and `system:authenticated` |
| UID | The UID of the ServiceAccount object |
| Extra | Pod name and UID, node name and UID, and a credential ID, when the token carries them |

RBAC (role-based access control) binds permissions to the name or to a group. A new ServiceAccount has no permissions beyond those that every authenticated user or every service account has. The two group names explain a common mistake: a binding to `system:serviceaccounts` grants something to every pod in the cluster.

### The `default` ServiceAccount

The ServiceAccount controller in `kube-controller-manager` watches namespaces and ServiceAccounts. For each namespace in phase `Active` it makes sure that a ServiceAccount called `default` exists. If you delete it, the controller creates it again, with a new UID.

A Pod that names no ServiceAccount gets `default`. So every permission given to `default` goes to every pod in the namespace whose author did not think about identity. Give `default` nothing.

### Why identity is an object

A ServiceAccount could have been a plain string in the Pod. Making it an object gives it a UID and a place for annotations. The UID matters most: if somebody deletes `web` and creates another `web`, old tokens do not work for the new one, because the UID inside them no longer matches.

The Pod field `spec.serviceAccountName` cannot be changed after creation. To change the identity of a workload, change the Pod template and roll it out. (`spec.serviceAccount` is a deprecated alias.)

## How a pod gets its token

```mermaid
sequenceDiagram
  participant C as Client or controller
  participant A as API server
  participant K as kubelet
  participant V as Projected volume
  participant P as Application
  C->>A: "POST Pod (serviceAccountName: web)"
  A->>A: "ServiceAccount admission: account exists? add volume and mounts"
  A-->>K: "watch: Pod bound to this node"
  K->>A: "POST serviceaccounts/web/token (bound to Pod name and UID)"
  A->>A: "authorize node, check Pod, build claims, sign"
  A-->>K: "TokenRequest status: token, expirationTimestamp"
  K->>V: "write file atomically"
  P->>V: "read token"
  P->>A: "request with header Authorization: Bearer"
  loop "every pod sync"
    K->>K: "older than 80% or 24 h? request a new one"
  end
```

### Step 1: admission changes the Pod

The `ServiceAccount` admission plugin is on by default. When a Pod is created it does the following, in this order (`plugin/pkg/admission/serviceaccount/admission.go`):

1. A mirror pod is not changed. It is rejected if it refers to a ServiceAccount, a Secret or a token projection.
2. An empty `serviceAccountName` becomes `default`.
3. The ServiceAccount must exist. The plugin looks in its cache and then asks the API directly. For `default` it tries up to 10 times, 100 to 200 ms apart, because the controller may not have created it yet in a new namespace. If it is missing, the Pod is rejected with `error looking up service account shop/web`.
4. If automounting is on, the plugin adds one volume and mounts it in every container.
5. If the Pod has no `imagePullSecrets`, it copies those of the ServiceAccount. It does not merge: one entry in the Pod replaces the whole inherited list.

The added volume looks like this. The suffix is random:

```yaml
volumes:
  - name: kube-api-access-x7k2p
    projected:
      defaultMode: 420
      sources:
        - serviceAccountToken:
            path: token
            expirationSeconds: 3607
        - configMap:
            name: kube-root-ca.crt
            items:
              - key: ca.crt
                path: ca.crt
        - downwardAPI:
            items:
              - path: namespace
                fieldRef:
                  apiVersion: v1
                  fieldPath: metadata.namespace
```

It is mounted read-only at `/var/run/secrets/kubernetes.io/serviceaccount`. The three files are what a client library needs: a credential, the certificate authority to check the API server with, and the pod's own namespace. The odd number 3607 is a signal, explained under "The extension to one year".

Details that matter in practice:

- **A container that already mounts something at that path is skipped.** If all containers do, no volume is added.
- **Ephemeral debug containers do not get the mount.** The plugin changes Pods only at creation, and for containers added through the alpha `dynamic` subresource (derived from the same file).
- **`automountServiceAccountToken: false` does not remove the identity.** The Pod still runs as its ServiceAccount, can still ask for tokens through a volume you write yourself, and the node can still request tokens for it. It removes only the automatic volume.

### Step 2: the kubelet requests the token

For each `serviceAccountToken` source, the kubelet sends a TokenRequest. This is a create call on a *subresource* (a separate endpoint that belongs to an object). Nothing is stored in etcd. The kubelet's body is equivalent to this:

```yaml
apiVersion: authentication.k8s.io/v1
kind: TokenRequest
spec:
  audiences: []
  expirationSeconds: 3607
  boundObjectRef:
    apiVersion: v1
    kind: Pod
    name: web-5d9c7b8f6d-q4x2m
    uid: 3f0c2a54-8f0e-4b8e-9d0a-6f2b1c7e5a11
```

The path is `POST /api/v1/namespaces/shop/serviceaccounts/web/token`. Before the API server signs, three controls apply to a kubelet:

| Control | Rule |
|---|---|
| Node authorizer | Only for a ServiceAccount used by a pod on this node |
| `NodeRestriction` admission plugin | The token must be bound to a Pod, by name and UID, and that Pod must run on this node |
| `NodeRestriction` with `ServiceAccountNodeAudienceRestriction` (beta, on since v1.33) | At most one audience, and it must appear in a token projection of the Pod or in the `tokenRequests` of a CSI driver (storage plugin) that the Pod uses. Otherwise the node needs an explicit permission, shown under image pulls below |

`NodeRestriction` is not on by default in `kube-apiserver`; kubeadm enables it. [[01 - The Kubernetes Threat Model and Attack Paths]] describes what these controls mean for a compromised node.

### Step 3: the API server builds and signs

The handler (`pkg/registry/core/serviceaccount/storage/token.go`) works as follows:

1. Read the ServiceAccount. If the request carries a UID that differs, answer with a conflict (`TokenRequestServiceAccountUIDValidation`, beta, on since v1.34).
2. If no audience was given, use the API server's own audiences.
3. Validate: at least 600 seconds, at most 2^32 seconds.
4. Read the bound object. For a Pod, its `spec.serviceAccountName` must be this ServiceAccount. If the Pod has a node, read the Node too, for its UID.
5. Shorten the expiry to `--service-account-max-token-expiration` if that flag is set and lower, and add a warning to the response.
6. Apply the one-year extension if the conditions hold (below).
7. Build the claims, sign, and return the token and an expiry time.

A token can be bound to one object:

| `boundObjectRef` | Typical use | State in v1.38 |
|---|---|---|
| none | `kubectl create token web` | Stable |
| Pod | All projected tokens | Stable |
| Secret | Revoke a token by deleting a Secret of your own | Stable |
| Node | Agents whose access should end with the machine | Stable since v1.33 |
| ValidatingWebhookConfiguration, MutatingWebhookConfiguration | Tokens with which an API server authenticates itself to a webhook, for 10 minutes | Alpha since v1.37, off (`APIServerWebhookAuthenticationToken`) |

### Step 4: the file

The kubelet writes the token into a tmpfs (memory-backed) volume with the atomic writer described in [[09 - ConfigMaps, Secrets and the Downward API]]. A reader sees the old token or the new one, never half of one.

Permissions need one remark. If all containers of the pod run as the same `runAsUser`, the kubelet makes that user the owner and sets the mode to `0600`. The documentation adds the consequence: an ephemeral container must use the same user to read the token. A mount that uses `subPath` never receives a renewed token.

### Tokens for other audiences

An **audience** names the system that should accept a token. Any receiver of a bearer token could replay it, so a token for a second system must not be the one that opens the API server. Ask for a separate one:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  serviceAccountName: web
  automountServiceAccountToken: false
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: billing-token
          mountPath: /var/run/secrets/billing
          readOnly: true
  volumes:
    - name: billing-token
      projected:
        sources:
          - serviceAccountToken:
              path: token
              audience: https://billing.example.com
              expirationSeconds: 3600
```

This pod can prove its identity to the billing service and holds nothing that the API server would accept. A TokenRequest may name several audiences. The API reference warns that this implies a high degree of trust between them, because each one can use the token at the others. The volume source allows only one.

## Inside a bound token

This is the payload of the automatically mounted token of one `web` pod. The structure comes from `pkg/serviceaccount/claims.go`.

> [!info] Illustrative
> Built by hand from the claim structure in the source. Times are computed from an issue time of 2027-01-15 09:00:00 UTC. The UIDs and the key ID are invented.

Header:

```json
{
  "alg": "RS256",
  "kid": "SVtlE1fsNoC4jFeBDO7pvwWh3dBVOx5i5-eh9Zd9Iuo"
}
```

Claims:

```json
{
  "aud": ["https://oidc.example.com/clusters/prod"],
  "exp": 1831539600,
  "iat": 1800003600,
  "iss": "https://oidc.example.com/clusters/prod",
  "jti": "0b7d5a5e-4b0f-4a44-9a53-0d3b5f0f7c21",
  "kubernetes.io": {
    "namespace": "shop",
    "node": {
      "name": "node-b",
      "uid": "a8a3f0de-5c77-4c1e-8c7b-2a6f0c1d9e42"
    },
    "pod": {
      "name": "web-5d9c7b8f6d-q4x2m",
      "uid": "3f0c2a54-8f0e-4b8e-9d0a-6f2b1c7e5a11"
    },
    "serviceaccount": {
      "name": "web",
      "uid": "c1b7e6d2-93f4-4f0a-8f5e-7d1a2b3c4d5e"
    },
    "warnafter": 1800007207
  },
  "nbf": 1800003600,
  "sub": "system:serviceaccount:shop:web"
}
```

### The header

| Field | Meaning |
|---|---|
| `alg` | Signature algorithm. `RS256` for RSA keys; `ES256`, `ES384`, `ES512` for elliptic curve keys. The post-quantum `ML-DSA-44`, `-65` and `-87` need `ServiceAccountTokenMLDSA`, new beta in v1.38, off unless the minimum compatibility version is 1.38 |
| `kid` | Key ID. For keys loaded from files: the SHA-256 hash of the DER-encoded public key, in base64url without padding. A hash does not reveal the key, and a verifier can pick the right key at once |
| `typ` | Must be `JWT` when an external signer builds the header |

### The standard claims

| Claim | Value | Who should check it |
|---|---|---|
| `iss` | Issuer: the first `--service-account-issuer` | Everyone. It selects the keys |
| `sub` | Subject: `system:serviceaccount:<namespace>:<name>` | Everyone. It is the identity |
| `aud` | Audience, always written as a list | Everyone. It must contain the receiver's own name |
| `iat`, `nbf` | Issued at, not valid before. Both are the issue time | Everyone |
| `exp` | Expiry | Everyone |
| `jti` | A random UUID for this token | For audit. It appears as credential ID `JTI=<uuid>` |

### The Kubernetes claims

They sit together under `kubernetes.io`:

| Claim | Present when | Checked by the API server |
|---|---|---|
| `namespace` | Always | Used to look up the objects |
| `serviceaccount.name`, `.uid` | Always | Object must exist with this UID |
| `pod.name`, `.uid` | Bound to a Pod | Object must exist with this UID |
| `node.name`, `.uid` | Bound to a Pod that has a node | **No.** Copied for information only |
| `node.name`, `.uid` | Bound to a Node, without a `pod` claim | Object must exist with this UID |
| `secret.name`, `.uid` | Bound to a Secret | Object must exist with this UID |
| `validatingwebhookconfiguration`, `mutatingwebhookconfiguration`, `attestations` | Bound to a webhook configuration (alpha) | Object must exist, and the attestation must be present |
| `warnafter` | The lifetime was extended | After this time the request succeeds, and is recorded as stale |

If the Node object cannot be found when the token is issued, the token carries the node name without a UID.

Why include the node if nobody checks it? KEP-4193 gives the reason. A service that knows from another source which machine is calling can compare it with the claim, and so detect a token that was stolen and replayed from elsewhere. Not checking it for pod tokens was deliberate too: it avoids changing how existing pod tokens are validated, and a deleted Node leads to deletion of its Pods after a while, which invalidates their tokens anyway.

> [!warning] A token is readable by everyone who holds it
> Base64url is an encoding, not encryption. Names of namespaces, pods and nodes leave the cluster with every token you send to an outside system.

## What the API server checks

For a request with a bearer token, the service account authenticator does this (`pkg/serviceaccount/jwt.go` and `claims.go`):

1. Read `iss` without trusting it. If it is not one of the configured issuers, let the next authenticator try.
2. Find the public key by `kid` and verify the signature. Without a match: `invalid signature, no keys found`.
3. Compare `aud` with the API server's audiences, from `--api-audiences` or, by default, the issuer.
4. Check `exp` and `nbf`. The library allows 60 seconds of clock difference, so a token is accepted until one minute after `exp`.
5. Look up the ServiceAccount: it must exist and have the UID in the token.
6. Look up the bound object in the same way. An object with a `deletionTimestamp` more than 60 seconds in the past counts as gone, even if a finalizer still holds it.
7. Return the user, with the pod, node and credential ID as extra fields.

The lookups use the API server's informer caches and fall back to a direct read. A successful result is cached for 10 seconds. The client sees only `401 Unauthorized` on failure; the reason is in the API server's log, or in a TokenReview.

### Revoking a token

There is no list of issued tokens and no revoke call. What you can do is remove something that the token depends on:

| Action | Effect on the API server | Effect on outside verifiers |
|---|---|---|
| Delete the Pod | This pod's tokens stop working | None until `exp` |
| Delete the ServiceAccount and create it again | All its tokens stop working | None until `exp` |
| Remove the public key and restart the API servers | All tokens signed with it stop working | Stop once their cached key set is refreshed |

Removing RBAC permissions takes effect as well, but it limits the identity rather than the token.

## Lifetime and rotation

Three clocks run at the same time, and they are easy to confuse:

- the **expiry in the token** (`exp`), which verifiers enforce;
- the **expiry in the TokenRequest response** (`status.expirationTimestamp`), from which the kubelet plans;
- the **refresh in the application**, which decides how old a token is really used.

### Requested and granted expiry

| Rule | Value | Source |
|---|---|---|
| Default | 3600 s, for a projection you write and for TokenRequest | `defaults.go` of both API groups |
| Injected by admission | 3607 s | `WarnOnlyBoundTokenExpirationSeconds` |
| Minimum | 600 s | Validation |
| Maximum | 2^32 s, or `--service-account-max-token-expiration` if set | Validation and flag |
| Allowed range of that flag | 1 hour to 2^32 s. Unset by default | `pkg/controlplane/apiserver/options/options.go` |

Without the maximum flag, anybody who may create tokens may ask for one that lasts for years. Set it.

### The extension to one year

The Secret-based tokens of the past never expired, and many programs read the file once at start. When bound tokens replaced them in pods (on by default from v1.21, stable in v1.22), those programs would have failed after one hour. KEP-1205 chose a soft landing:

1. Admission asks for exactly 3607 seconds, an unusual number that works as a marker.
2. If all these conditions hold, the API server sets `exp` to 365 days (31,536,000 s) after issue and puts the original deadline into `warnafter`:
   - `--service-account-extend-token-expiration` is `true`, which is the default;
   - the token is bound to a Pod;
   - the granted expiry is exactly 3607 s;
   - all requested audiences belong to the API server.
3. The response still reports 3607 seconds. The kubelet therefore renews the token as if it lasted an hour.
4. A request with a token older than `warnafter` succeeds, but it increments the metric `serviceaccount_stale_tokens_total` and adds the audit annotation `authentication.k8s.io/stale-token`.

The metric tells you whether a cluster still has clients that never re-read the file, and the audit annotation tells you which ones. When it stays at zero, set the flag to `false`.

> [!warning] The maximum does not limit the extension
> The flag reference says that the extension ignores `--service-account-max-token-expiration`. With a maximum of 24 hours and the extension on, injected tokens are still valid for a year, and the API server logs a warning at start. One exception follows from the code: a maximum below 3607 s, such as `1h`, shortens the request first, the marker no longer matches, and no extension happens.

Tokens for an outside audience are never extended, because of the last condition. The exception is an outside audience that you also list in `--api-audiences`; do not do that.

### When the kubelet renews

The kubelet's token manager (`pkg/kubelet/token/token_manager.go`) keeps tokens in memory. It requests a new one when the current token is older than 80% of its lifetime or older than 24 hours, whichever is first. A random 0 to 9 seconds is subtracted to spread the load. The check runs only when the volume is processed in a pod sync, which happens every 60 to 90 seconds ([[09 - ConfigMaps, Secrets and the Downward API]]).

| Requested | 80% point | Renewal due after (minus up to 9 s) | On disk at the latest (plus 90 s) |
|---|---|---|---|
| 600 s | 480 s | 8 min | 9 min 30 s |
| 3600 s | 2880 s | 48 min | 49 min 30 s |
| 3607 s | 2886 s | 48 min 6 s | 49 min 36 s |
| 7200 s | 5760 s | 1 h 36 min | 1 h 37 min 30 s |
| 86,400 s | 69,120 s | 19 h 12 min | 19 h 13 min 30 s |
| 172,800 s | 138,240 s | 24 h (the 24 hour rule wins) | 24 h 1 min 30 s |

The 24-hour rule takes over for lifetimes above 30 hours (80% of 30 h is 24 h).

What happens when renewal fails:

- **The old token is still valid by the reported expiry:** the kubelet logs `Couldn't update token` and keeps it. It tries again on the next sync.
- **It has expired:** the volume update fails with `token ... expired and refresh failed`. The old file stays in place.
- **The kubelet restarts:** its cache is empty, so it requests new tokens. Old ones are not cancelled.

An API server outage shorter than the last 20% of the lifetime is therefore harmless: about 12 minutes for a one-hour token, and only 2 minutes for a 10-minute one.

### The application's part

The documentation says that re-reading the file on a schedule, for example every 5 minutes, is often good enough. Go programs that use client-go's in-cluster configuration get this for free: the library caches the token for one minute and reads the file again about 10 seconds before that minute ends. It does not re-read early after a 401 (derived from `staging/src/k8s.io/client-go/transport/round_trippers.go`). Programs that read the file once, or copy the token into an environment variable, are the ones that become stale.

## Trusting cluster tokens from outside

### Two ways to verify

A service that receives a cluster token can ask the API server, or do the work itself.

| | TokenReview | Issuer discovery and keys |
|---|---|---|
| How | Send the token to `POST /apis/authentication.k8s.io/v1/tokenreviews` | Verify the signature with published public keys |
| Needs | A connection to the API server, and permission to create `tokenreviews` (role `system:auth-delegator`) | Access to two public documents |
| Notices a deleted Pod or ServiceAccount | Yes | No. Accepted until `exp` |
| Load | One call per check, unless cached | Almost none |
| Fits | Services inside or near the cluster. Recommended by the documentation | Clouds, other clusters, large scale |

With TokenReview, always set `spec.audiences` to your own name and check that `status.audiences` contains it. If you leave it out, the API server checks for *its own* audience, so your service would accept only tokens that also open the API server, which clients should never send you.

### The two documents

OIDC (OpenID Connect) is a login standard on top of signed tokens. It defines where an issuer publishes its metadata. Kubernetes serves the part that a verifier needs:

| Path on the API server | Content |
|---|---|
| `/.well-known/openid-configuration` | The discovery document |
| `/openid/v1/jwks` | The JWKS (JSON Web Key Set): the public keys |

```json
{
  "issuer": "https://oidc.example.com/clusters/prod",
  "jwks_uri": "https://oidc.example.com/clusters/prod/openid/v1/jwks",
  "response_types_supported": ["id_token"],
  "subject_types_supported": ["public"],
  "id_token_signing_alg_values_supported": ["RS256"]
}
```

```json
{
  "keys": [
    {
      "use": "sig",
      "kty": "RSA",
      "kid": "SVtlE1fsNoC4jFeBDO7pvwWh3dBVOx5i5-eh9Zd9Iuo",
      "alg": "RS256",
      "n": "<modulus, base64url>",
      "e": "AQAB"
    }
  ]
}
```

KEP-1393 aims for OIDC *compatibility*, not full compliance. There is no login page and no token endpoint. Both answers carry `Cache-Control: public, max-age=3600` when the keys come from files.

### The trace

```mermaid
sequenceDiagram
  participant P as Pod web
  participant B as billing.example.com
  participant I as Issuer URL
  Note over B: "configured once: trusted issuer, own audience, allowed subjects"
  P->>B: "HTTPS request with the token"
  B->>B: "read iss from the unverified token, compare with the trusted issuer"
  B->>I: "GET {iss}/.well-known/openid-configuration (if not cached)"
  I-->>B: "issuer, jwks_uri, algorithms"
  B->>I: "GET jwks_uri (if not cached)"
  I-->>B: "public keys"
  B->>B: "pick key by kid, verify signature"
  B->>B: "check aud, exp, nbf"
  B->>B: "map sub to permissions"
  B-->>P: "200, or 401 or 403"
```

The chain of trust has four links:

1. The verifier trusts the **issuer URL**, because an administrator configured it.
2. TLS proves that the documents really come from that URL.
3. The key set proves that the **signature** was made by the holder of the private key.
4. The verifier trusts the holder, the API server, to tell the truth in `sub`.

The weakest links are visible at once. Whoever controls the web server behind the issuer URL can publish their own keys. Whoever holds the private key, or may create tokens for a ServiceAccount, can be that identity everywhere.

A verifier must never fetch keys from an issuer that it only learned from the token. It must also use `jwks_uri` as given and not guess the path: Amazon EKS, for example, serves its keys under `/keys`.

### Making the issuer reachable

By default these two paths need a login. The ClusterRole `system:service-account-issuer-discovery` is bound only to the group `system:serviceaccounts`. Your options:

- **Publish copies** of the two documents on a public HTTPS server. Set `--service-account-issuer` to that server's URL and `--service-account-jwks-uri` to the public key set. The API server itself stays private. Managed clouds work in this way.
- **Bind the role to `system:unauthenticated`**, if the API server is reachable from the verifier. The documents contain only public keys, but this requires anonymous requests to be allowed for these paths ([[02 - Authentication]]).
- **Upload the key set** to the verifier, if it supports that. You then have to repeat it at every rotation.

If the issuer is not an `https` URL, or has a query or a fragment, the API server logs an error and does not serve the endpoints. Tokens are still issued.

kubeadm sets the issuer to `https://kubernetes.default.svc.<cluster domain>`. That name exists only inside the cluster, and it is the same in every cluster with the default domain. For federation, choose a unique, public issuer URL, preferably before the first workload depends on it.

### Changing the issuer or the key

**Issuer.** The flag `--service-account-issuer` can be repeated. The first value is used for new tokens, and all values are accepted. Put the new URL first and keep the old one second until the old tokens are gone. Set `--api-audiences` explicitly during such a change, so that you decide which audiences new tokens carry (see the differences table).

**Key.** The second worked example gives the order and the waiting times. The principle is the same for every signature system: publish the new key, wait for caches, sign with it, wait for old tokens, and only then remove the old key.

### Signing outside the API server

The private key normally lies in a file on every control plane machine, and the API server reads it at start. KEP-740 lists the two drawbacks: rotation needs a restart, and whoever can read that disk can sign any identity.

With `--service-account-signing-endpoint` (stable and always available since v1.36), the API server calls a local process over a Unix socket instead. That process, the *external signer*, usually talks to a hardware module or a cloud key service. It implements three gRPC (remote procedure call) methods:

| Method | Called | Purpose |
|---|---|---|
| `Metadata` | At start | Reports the longest lifetime the signer supports, at least 600 s |
| `FetchKeys` | At start, periodically as the signer suggests, and when an unknown `kid` arrives | Public keys for validation and for the key set |
| `Sign` | For every token | Receives the claims, returns header and signature |

The flag cannot be combined with `--service-account-key-file` or `--service-account-signing-key-file`. The signer must be running before the API server can start, and if it stops, no new tokens can be issued. The signer's maximum also caps the one-year extension: the result is the smaller of the two.

## Legacy tokens stored in Secrets

Before v1.24, Kubernetes created a Secret of type `kubernetes.io/service-account-token` for every ServiceAccount. KEP-1205 names what was wrong with it: the token had no audience and no expiry, it sat in a readable object, and it cost one Secret per account.

| | Bound token | Secret-based token |
|---|---|---|
| Issuer claim | Your issuer URL | `kubernetes/serviceaccount` |
| Audience | Yes | None. Accepted for the API server only |
| Expiry | Yes | None |
| Bound to | Pod, Node, Secret | The Secret that holds it, and the ServiceAccount |
| Stored | tmpfs on the node | etcd, backups, every reader of the Secret |
| Signed by | API server or external signer | `kube-controller-manager` |

Nothing is created automatically any more. You can still ask for one by creating the Secret yourself:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: ci-token
  namespace: shop
  annotations:
    kubernetes.io/service-account.name: ci
type: kubernetes.io/service-account-token
```

The token controller sees the Secret, checks that the ServiceAccount exists, and fills in `token`, `ca.crt` and `namespace`. If the ServiceAccount is deleted, it deletes the Secret. It runs only if `kube-controller-manager` has `--service-account-private-key-file`. The API server accepts such a token only while the Secret exists and holds exactly this token, so deleting the Secret revokes it.

### How unused ones are removed

Two loops cooperate to retire what old clusters still carry (KEP-2799):

1. **Tracking, in the API server.** Every use of a Secret-based token sets the label `kubernetes.io/legacy-token-last-used` on its Secret, with a precision of one day. The ConfigMap `kube-system/kube-apiserver-legacy-service-account-token-tracking` records since when this has been done.
2. **Cleaning, in `kube-controller-manager`.** Once every 24 hours the cleaner looks at each such Secret. A Secret is a candidate if it is auto-generated, no Pod refers to it, and it was neither created nor used within the clean-up period, which is one year by default (`--legacy-service-account-token-clean-up-period`).
   - First visit: it adds the label `kubernetes.io/legacy-token-invalid-since`. The API server now rejects the token.
   - After another full period without use: it deletes the Secret.

If a rejected token turns out to be needed, remove the `invalid-since` label and it works again. A rejected attempt also refreshes the last-used date, which postpones deletion.

> [!danger] "Auto-generated" means "listed in the ServiceAccount"
> The cleaner recognises an auto-generated Secret by its name in the ServiceAccount's `secrets` list. If you add a Secret that you created by hand to that list, the cleaner treats it as auto-generated and may invalidate and delete it. The documentation warns against doing so. Manually created tokens outside the list are never cleaned up, so you have to track them yourself.

## Image pulls with the pod's identity

Before the pod runs, its image must be pulled, and a private registry wants a credential. Two older ways exist: a pull Secret, which is long-lived and readable, or a credential of the node, which every pod on the node shares. KEP-4412 adds a third: use the ServiceAccount token of the pod that needs the image.

A **credential provider** is a program on the node that the kubelet runs to obtain registry credentials. If its configuration contains `tokenAttributes`, the kubelet gives it a token (`KubeletServiceAccountTokenForCredentialProviders`, beta, on since v1.34):

```yaml
# not-validated: kubelet configuration file, not an API object (fields checked against staging/src/k8s.io/kubelet/config/v1/types.go)
apiVersion: kubelet.config.k8s.io/v1
kind: CredentialProviderConfig
providers:
  - name: example-credential-provider
    apiVersion: credentialprovider.kubelet.k8s.io/v1
    matchImages:
      - registry.example.com
    defaultCacheDuration: 10m
    tokenAttributes:
      serviceAccountTokenAudience: registry.example.com
      cacheType: Token
      requireServiceAccount: true
      requiredServiceAccountAnnotationKeys:
        - registry.example.com/role
```

The sequence for one pull:

1. The image matches `matchImages`. The kubelet reads the ServiceAccount and collects the listed annotations. If a required one is missing, it skips this provider.
2. It requests a token for the configured audience, bound to the Pod, valid for 3600 s.
3. It starts the program and passes image, token and annotations as JSON on standard input. The limit is one minute.
4. The program exchanges the token at the registry or cloud, usually through issuer discovery as above, and returns a user name and password.
5. The kubelet caches the result and pulls.

`cacheType` is a security decision. `Token` caches per token, so pods do not share results. `ServiceAccount` caches for all pods of the same ServiceAccount, which is correct only if the returned credential does not depend on the pod. If a provider returns the token itself as the password, only `Token` is accepted.

The Pod does not mention the registry audience, so the `NodeRestriction` audience check from step 2 would refuse it. Grant it to the nodes explicitly:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: node-token-audience-registry
rules:
  - apiGroups: [""]
    resources: ["registry.example.com"]
    verbs: ["request-serviceaccounts-token-audience"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: node-token-audience-registry
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: node-token-audience-registry
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: Group
    name: system:nodes
```

The "resource" here is the audience, and `resourceNames` may limit the ServiceAccounts. What happens when another pod wants an image that is already on the node is a separate question, covered in [[09 - Image and Supply Chain Security]].

## Certificates instead of tokens

A bearer token has a basic weakness: whoever receives it can use it. A certificate does not. The private key stays with its owner, and only the public part travels. Two APIs, both stable and on by default since v1.37, bring this to pods.

### ClusterTrustBundle: whom to trust

A **ClusterTrustBundle** is a cluster-scoped object with a set of CA (certificate authority) certificates. It replaces the habit of copying a CA into a ConfigMap in every namespace.

- With `spec.signerName`, the bundle belongs to a signer. Its name must start with the signer's name, with `:` in place of `/`, and writing it needs the verb `attest` on that signer. So a namespace user cannot plant a false CA for it.
- Without a signer, it is a free-standing bundle, protected by ordinary RBAC. Its name must not contain a colon.
- All service accounts may read all bundles. They hold public data.

Pods consume it through the projected source `clusterTrustBundle`. The kubelet merges and deduplicates the certificates and keeps the file current. With `signerName`, a missing `labelSelector` selects nothing and an empty one (`{}`) selects all. If nothing matches, the pod does not start unless `optional: true` is set.

`kube-controller-manager` publishes a bundle for the signer `kubernetes.io/kube-apiserver-serving`. With `KubeAPIServerWorkloadsTrust` (new alpha in v1.38, off), the automatic token volume takes `ca.crt` from this bundle instead of the ConfigMap `kube-root-ca.crt`.

### Pod certificates: who I am

```yaml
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
        - name: tls
          mountPath: /var/run/tls
          readOnly: true
  volumes:
    - name: tls
      projected:
        sources:
          - podCertificate:
              signerName: example.com/workload
              keyType: ECDSAP256
              maxExpirationSeconds: 86400
              credentialBundlePath: credentialbundle.pem
          - clusterTrustBundle:
              signerName: example.com/workload
              labelSelector: {}
              path: ca.pem
```

What happens:

1. The kubelet generates a key pair. The private key stays in its memory and in the tmpfs volume.
2. It creates a **PodCertificateRequest** in the pod's namespace. The object names the signer, and the name and UID of the Pod, the ServiceAccount and the Node.
3. `NodeRestriction` checks that all of these are true for a pod running on the requesting node. A signer can therefore rely on them, and does not have to know about node isolation.
4. A **signer**, a controller that you install, issues or denies. There is no separate approval step. It writes `status.certificateChain`, `notBefore`, `notAfter` and `beginRefreshAt`.
5. The kubelet writes the key and the chain into one file. The pod cannot start before that.
6. At `beginRefreshAt`, plus a random delay of up to 5 minutes, the kubelet repeats the process with a **new** key.

| Limit | Value |
|---|---|
| `maxExpirationSeconds` | 3600 to 7,862,400 (91 days). Default 86,400 |
| Issued lifetime | At least 1 hour. `kubernetes.io` signers: at most 24 hours |
| `beginRefreshAt` | At least 10 minutes after `notBefore` and 10 minutes before `notAfter` |
| Request objects | Deleted when older than 15 minutes, checked every 5 minutes |

`Denied` and `Failed` are final for that pod. The kubelet does not ask again, not even when a *renewal* is denied. In that case the pod keeps its old certificate until it expires, and only a new pod gets a new chance (derived from `pkg/kubelet/podcertificate/podcertificatemanager.go`). A signer should therefore use these conditions only for permanent errors.

Kubernetes provides the machinery, not a ready identity system. The API reference reserves the signer `kubernetes.io/kube-apiserver-client-pod` for client certificates to the API server, and says that it is not implemented. A built-in signer for server certificates of Services, `kubernetes.io/service-serving`, is new alpha in v1.38 and off (`KubeServingCertificatesSigner`, KEP-6283). For everything else, a third-party signer is needed.

## Cloud workload identity in outline

A pod that calls a cloud API used to need a stored cloud key, or borrowed the credentials of its node. All large clouds now offer an exchange: a cluster token goes in, a short-lived cloud credential comes out. The descriptions below follow the vendors' pages, read 2026-12-28. Setup and details are in [[01 - EKS - What Differs]] and [[03 - GKE and AKS - What Differs]].

| | EKS IRSA | EKS Pod Identity | GKE Workload Identity Federation | AKS workload identity |
|---|---|---|---|---|
| Who validates the cluster token | IAM and STS, with the cluster's public issuer | The EKS Auth API | Google's Security Token Service | Microsoft Entra ID, with the cluster's public issuer |
| Audience | `sts.amazonaws.com` | `pods.eks.amazonaws.com` | Handled by the GKE metadata server | `api://AzureADTokenExchange` |
| Who performs the exchange | The SDK in the pod | An agent on the node | The metadata server on the node | The SDK in the pod |
| Where the mapping is stored | Role trust policy, plus an annotation on the ServiceAccount | An association in EKS | IAM policy that names the Kubernetes identity | Federated credential on the Entra identity |

**EKS IRSA** (IAM roles for service accounts). Each cluster has a public issuer, which you register as an identity provider in AWS IAM. A webhook sees the annotation `eks.amazonaws.com/role-arn` on the ServiceAccount and sets `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE` in the pod. The SDK sends the token to `AssumeRoleWithWebIdentity`. The role's trust policy compares `aud` and `sub`. EKS rotates the signing key every 7 days.

**EKS Pod Identity.** EKS adds a token volume and the address of a node-local agent to the pod. The SDK asks the agent, and the agent calls `AssumeRoleForPodIdentity`. No identity provider has to be created in IAM, and one trust policy works for all clusters. The projected token is requested for 24 hours.

**GKE.** The cluster is registered as an identity provider in a pool named `PROJECT_ID.svc.id.goog`. The GKE metadata server on each node intercepts requests to the usual metadata address, obtains a Kubernetes token for the calling pod, and exchanges it for a federated access token. IAM policies can name the Kubernetes identity directly. Pods with `hostNetwork: true` are, with one documented exception, not covered.

**AKS.** A webhook changes pods with the label `azure.workload.identity/use: "true"` and adds a token volume and environment variables. Entra ID reads the cluster's discovery document and exchanges the token if a federated identity credential matches.

Three risks are common to all of them:

- **The mapping is by name.** Whoever can create a Pod with that ServiceAccount, or a token for it, gets the cloud permissions. RBAC in the namespace becomes part of your cloud security.
- **Identity can be shared by accident.** Google calls this *identity sameness*: clusters in one pool that have the same namespace and ServiceAccount name are the same identity to IAM. A trust policy with a wildcard in `sub` has a similar effect.
- **The node's own credentials remain.** AWS states that pods can still reach the node role if access to the instance metadata service is not restricted.

## SPIFFE and SPIRE in outline

SPIFFE is a vendor-neutral standard for workload identity. SPIRE is a widely used implementation. They matter when workloads outside Kubernetes, or in many clusters, need one common identity system. This outline follows the project's pages, read 2026-12-28.

| SPIFFE term | Meaning | Nearest Kubernetes idea |
|---|---|---|
| Trust domain | The root of trust, with its own root keys | The issuer |
| SPIFFE ID | `spiffe://<trust domain>/<path>` | `sub` |
| SVID | Signed document with one SPIFFE ID, as X.509 certificate or JWT | Pod certificate, or token |
| Trust bundle | CA certificates of a trust domain | ClusterTrustBundle, JWKS |
| Workload API | Local socket that hands out SVIDs without asking for a credential | Projected volume |

SPIRE builds trust in two steps. **Node attestation:** an agent on each node proves to the server which node it is. On Kubernetes the `k8s_psat` plugin does this with a projected ServiceAccount token for the audience `spire-server`, which the server checks with TokenReview. **Workload attestation:** when a process calls the socket, the agent learns its process ID from the kernel, asks the kubelet which pod it belongs to, and compares the result with registration entries.

SPIRE therefore does not replace ServiceAccounts in a cluster; it starts from them. The project prefers X.509 SVIDs, because JWTs can be replayed. [[11 - Service Mesh]] shows mesh identities, which use the same ideas.

## Worked examples

### Example 1: one stolen token, two verifiers

> [!info] Illustrative
> Derived from `claims.go`, the token cache and the documented pod deletion rules. Nothing was run.

The pod `web` holds two tokens: the automatic one for the API server, and a 3600 s token for `https://billing.example.com`. Both are issued at 09:00:00 and copied by an attacker at 09:05. At 09:10:00 you delete the Pod. Its grace period is 30 s.

| Time | API server, automatic token | Billing service, offline check |
|---|---|---|
| 09:10:00 | Valid. `deletionTimestamp` is 09:10:30 | Valid |
| Normal case: containers stop by 09:10:30 at the latest and the object is removed | Rejected as soon as the object is gone, plus up to 10 s of cached success | Valid |
| Worst case: a finalizer holds the object | Rejected after 09:10:30 + 60 s = 09:11:30, plus up to 10 s = 09:11:40 | Valid |
| 10:00:00 | Rejected | Expired, plus the verifier's own clock tolerance |

Without the deletion, the automatic token would work until 2028-01-15, although the kubelet replaced the file at about 09:48. The billing service would have noticed the deletion with TokenReview. With a 600 s token, the attacker's window there would have closed at 09:10 instead of 10:00.

### Example 2: rotating the signing key

> [!info] Illustrative
> The order is my derivation from the flags, the 3600 s cache header, and the lifetimes above. Rehearse it on a test cluster.

The cluster uses key files, has three API servers, and one outside verifier that respects the cache header.

| Step | Action | Wait before the next step | Why |
|---|---|---|---|
| 1 | Add the **new public** key to `--service-account-key-file` on all API servers, and to published copies. Keep signing with the old key | Until all are restarted, plus 3600 s | Every API server and every verifier must know the key before the first token uses it |
| 2 | Switch `--service-account-signing-key-file` on all API servers | About 50 minutes | Kubelets renew one-hour tokens by themselves |
| 3 | Find what still uses the old key | See below | |
| 4 | Remove the old public key | | Everything signed with it stops working |

The wait at step 3 depends on what exists. Injected tokens are valid for 365 days with the extension on, so a client that never re-reads its file would break at step 4 at any earlier date. If `serviceaccount_stale_tokens_total` does not grow, there are no such clients. Tokens for other audiences live as long as they were requested for, up to the maximum that you set.

Secret-based tokens are different. They never expire and are signed by `kube-controller-manager` with its own flag. The token controller fills in a token only if the field is empty, so it does not re-sign existing Secrets. Before step 4, replace those Secrets.

If you skip the wait at step 1, new tokens carry a `kid` that a verifier's cached key set does not contain. A good verifier refetches the keys once for an unknown `kid`. A simple one rejects tokens for up to an hour.

### Example 3: is a 10-minute token practical?

> [!info] Illustrative
> Worst-case sum from the timers in the source.

| Step | Time after issue |
|---|---|
| Renewal due (80% of 600 s) | 480 s |
| Next pod sync, at the latest | 570 s |
| client-go reads the file again, at the latest (about 50 s cache) | 620 s |
| Token expires | 600 s |
| API server stops accepting it (60 s tolerance) | 660 s |

Against the API server it just works. Against a verifier without clock tolerance, up to 20 seconds of failures are possible in the worst case, and an API server outage of two minutes at the wrong moment is enough to lose the token. One hour is a calmer choice; use shorter lifetimes where revocation really matters, and make the client retry after a 401 with a freshly read file.

### Example 4: when does the cleaner delete an old Secret?

> [!info] Illustrative
> Computed from the date comparisons in `legacy_serviceaccount_token_cleaner.go`, with the default period of 365 days.

Tracking began on 2026-01-10. An auto-generated token was last used on 2026-03-01, and no pod mounts its Secret.

1. The cleaner does nothing before 2027-01-11, a full period after the day following the tracking date.
2. On 2027-03-02 the last use is more than 365 days old. The Secret gets `invalid-since: 2027-03-02`, and the token is rejected from now on.
3. On 2028-03-02 the label itself is more than 365 days old (2028 has a 29 February). The Secret is deleted.

A yearly job that used this token would fail in March 2027, with a year left to repair it.

## Good practice

- **Documented:** use tokens from the TokenRequest API or projected volumes, not Secret-based tokens (Service Accounts page).
- **Documented:** define the audience that your service accepts, and check it. Prefer TokenReview where the API server is reachable.
- **Documented:** turn off automounting for pods that do not call the API.
- **Rule of thumb:** one ServiceAccount per application, and no permissions for `default`. Shared identities cannot be separated later in RBAC, in cloud policies or in the audit log. Test: can you name the one application behind each binding?
- **Rule of thumb:** set `--service-account-max-token-expiration`, for example to 24 hours, and set the extension flag to `false` once the stale-token metric stays flat for a few weeks. Test on a staging cluster first, because clients that never re-read will break.
- **Rule of thumb:** choose a unique public issuer URL when you create the cluster, even if you do not federate yet. Changing it later touches every relying party.
- **Rule of thumb:** treat these permissions as "can become this identity": `create` on `serviceaccounts/token`, `create` on Pods or workloads in the namespace, `impersonate` on the ServiceAccount, and `create` plus `get` on Secrets. The built-in `edit` role includes all of them. Test it with `kubectl auth can-i create serviceaccounts/token`.
- **Rule of thumb:** in trust policies outside the cluster, match `iss`, `aud` and the full `sub`. Avoid wildcards.
- **Documented:** for external programs, use short-lived tokens requested on demand instead of a stored one. Better still, let the program log in with its own identity provider ([[02 - Authentication]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pods are not created; event `error looking up service account shop/web` | The ServiceAccount does not exist in this namespace | Create it, or correct `serviceAccountName` |
| Application works for an hour, then gets 401 | It read the token once, and the extension is off or the audience is external | Read the file again; update the client library |
| 401 directly after a pod starts, with `token audiences ... is invalid for the target audiences` in a TokenReview | Token for another audience was sent | Use the right file; compare `aud` with the receiver's name |
| All pods get 401 after a control plane change | Issuer or key was replaced without a transition | Accept the old issuer and public key again, then follow example 2 |
| 401 on some API servers only | They have different key files or issuers | Make the flags identical everywhere |
| Pod stuck in `ContainerCreating`, `is not authorized to request tokens for audience` | The node requested an audience that the Pod does not reference | Grant `request-serviceaccounts-token-audience`, or fix the Pod or CSIDriver |
| The cloud rejects the token | Wrong `sub` (namespace or name), wrong `aud`, or an old key set | Decode the token and compare every claim with the trust policy |
| The verifier cannot fetch discovery | Internal issuer name, or no anonymous access | Publish the documents at a reachable issuer URL |
| The SDK uses the node's cloud role | Annotation, label or webhook missing when the pod was created | Fix it and recreate the pod |
| Old automation fails with `has been marked invalid` | The cleaner invalidated an unused token | Remove the label for now; move to TokenRequest |
| Pod waits for a certificate | No signer is running for `signerName`, or the request was denied | Read the events; check the signer's controller |

## Debugging

Work from the pod outwards.

1. **Which identity and which volumes?** `kubectl get pod web -n shop -o yaml`. Look at `serviceAccountName`, `automountServiceAccountToken` and the projected sources.
2. **What does the token say?** Decode the middle part of a token on your own machine. Never paste a live token into a website. Check `iss`, `aud`, `sub`, `exp` and the pod UID.
3. **What does the API server think of it?** Create a TokenReview with the token and, for another service, its audience. `status.error` contains the reason that a 401 hides.
4. **May the identity do it?** 401 means "who are you?", and 403 means "you may not". For 403: `kubectl auth can-i list pods -n shop --as=system:serviceaccount:shop:web`.
5. **What does the cluster publish?** `kubectl get --raw /.well-known/openid-configuration` and `kubectl get --raw /openid/v1/jwks`. Compare `kid` with the token header, and `issuer` with the verifier's setting, character by character.
6. **Can the verifier reach it?** Fetch both URLs from the verifier's network, without credentials.

To request a test token: `kubectl create token web -n shop --audience https://billing.example.com --duration 10m`. The server may shorten it.

Signals worth collecting:

| Signal | Meaning |
|---|---|
| `serviceaccount_stale_tokens_total` | Clients that do not re-read the file |
| `serviceaccount_legacy_tokens_total`, `serviceaccount_legacy_manual_token_uses_total`, `serviceaccount_legacy_auto_token_uses_total` | Use of Secret-based tokens |
| Audit annotation `authentication.kubernetes.io/issued-credential-id` on TokenRequests | The ID of the issued token |
| `authentication.kubernetes.io/credential-id` in the user's extra fields | The same ID on every later request |

The last two together answer "who issued the token that made this request?": search the audit log for the TokenRequest with the same `JTI=` value ([[03 - Events, Audit Logs and Tracing]]).

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Default of `--api-audiences` | A list with a single element, the issuer URL (kube-apiserver reference, Configure Service Accounts) | A list of **all** configured issuers (`pkg/kubeapiserver/options/authentication.go`) | During an issuer change, new default tokens carry both URLs in `aud`. Set the flag explicitly |
| Default of `--service-account-key-file` | Falls back to `--tls-private-key-file` (kube-apiserver reference) | No fallback. Start fails unless a key file or a signing endpoint is set (same file) | Always set it |
| Speed of revocation | "Immediately" when the Pod is deleted (Service Accounts). Two other pages: 60 s after `deletionTimestamp` | The 60 s rule, or earlier when the object is gone, plus up to 10 s of cached success | Do not plan for instant revocation |
| Lifetime of the injected token | "By default, that is 1 hour" (Managing Service Accounts). The flag reference: up to 1 year | `exp` is 365 days after issue with default flags | Treat a copied token as long-lived |
| Missing required annotation for a credential provider | The kubelet returns an error (credential provider page and API reference) | The provider is skipped, with a log line only at verbosity 5 (`pkg/credentialprovider/plugin/plugin.go`) | The visible symptom is a failed pull without a credential |
| Which list limits `imagePullSecrets` under `enforce-mountable-secrets` | The ServiceAccount's `secrets` (Service Accounts) | The ServiceAccount's `imagePullSecrets` (`admission.go`) | The annotation is deprecated; avoid it |
| Audiences a node may always request | Empty, or the API server's configured audience (Node authorization page) | The requested string must equal one in the Pod or CSIDriver; an empty request matches only an empty projection (`noderestriction/admission.go`) | Omit `audience` for API server tokens |
| End of automatic token Secrets | Before v1.22 (Managing Service Accounts), v1.24 (same page and Service Accounts) | Not decidable from v1.38 code. The gate `LegacyServiceAccountTokenNoAutoGeneration` was on from v1.24 | Expect such Secrets in clusters created before v1.24 |

## Checklist

- [ ] Every application has its own ServiceAccount, and `default` has no permissions.
- [ ] Automounting is off where the API is not used.
- [ ] Clients re-read their token file. The stale-token metric is flat, and the extension is off or has a date for removal.
- [ ] `--service-account-max-token-expiration` is set.
- [ ] Every external service has its own audience and checks it.
- [ ] The issuer URL is unique, uses HTTPS, and is reachable by those who verify.
- [ ] The signing key is protected like a root password, and its rotation has been rehearsed.
- [ ] Secret-based tokens are listed, owned and being replaced.
- [ ] Trust policies in the cloud name the exact namespace and ServiceAccount.
- [ ] `create` on `serviceaccounts/token` is granted only where it is needed.
- [ ] Pods cannot reach the node's cloud credentials.

## Try it yourself

Use a throwaway cluster that you can afford to break.

1. **Read your own token.** Goal: decode the token of a running pod and explain every claim. Observe the distance between `iat`, `warnafter` and `exp`.
2. **Kill a token.** Goal: use a pod's token from another place, then delete the pod. Observe how long the token still works, and compare it with example 1.
3. **Be the relying party.** Goal: write a small program that validates a projected token for your own audience with only the discovery document and the key set. Observe what it answers after the pod has been deleted, and what TokenReview answers.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Service Accounts, `/docs/concepts/security/service-accounts/`
- Managing Service Accounts, `/docs/reference/access-authn-authz/service-accounts-admin/`
- Configure Service Accounts for Pods (including issuer discovery), `/docs/tasks/configure-pod-container/configure-service-account/`
- Projected Volumes, `/docs/concepts/storage/projected-volumes/`
- Certificates and Certificate Signing Requests (PodCertificateRequests, cluster trust bundles, signers), `/docs/reference/access-authn-authz/certificate-signing-requests/`
- Using Node Authorization, `/docs/reference/access-authn-authz/node/`
- Configure a kubelet image credential provider, `/docs/tasks/administer-cluster/kubelet-credential-provider/`
- kube-apiserver and kube-controller-manager references, `/docs/reference/command-line-tools-reference/`

KEPs (the GitHub repository `kubernetes/enhancements`, `keps/sig-auth`): 1205 Bound Service Account Tokens; 1393 Service Account signing key retrieval; 2799 Reduction of Secret-based Service Account Tokens; 4193 bound service account token improvements; 740 Support external signing of service account tokens; 4412 Projected Service Account Tokens for Kubelet Image Credential Providers; 3257 Cluster Trust Bundles; 4317 Pod Certificates; 6283 on using the certificate APIs in the platform.

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `pkg/serviceaccount/claims.go`, `jwt.go`, `legacy.go`, `openidmetadata.go`, `metrics.go`, `externaljwt/plugin/`
- `pkg/registry/core/serviceaccount/storage/token.go`, `pkg/registry/authentication/tokenreview/storage.go`, `pkg/apis/authentication/validation/validation.go`
- `plugin/pkg/admission/serviceaccount/admission.go`, `plugin/pkg/admission/noderestriction/admission.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `pkg/kubelet/token/token_manager.go`, `pkg/volume/projected/projected.go`, `pkg/credentialprovider/plugin/plugin.go`, `pkg/kubelet/podcertificate/podcertificatemanager.go`
- `pkg/controller/serviceaccount/`, `pkg/controller/certificates/cleaner/pcrcleaner.go`, `pkg/controlplane/controller/legacytokentracking/controller.go`
- `pkg/kubeapiserver/options/authentication.go`, `pkg/controlplane/apiserver/options/options.go`, `pkg/routes/openidmetadata.go`
- `staging/src/k8s.io/client-go/transport/token_source.go`, `staging/src/k8s.io/externaljwt/apis/v1/api.proto`, `staging/src/k8s.io/api/certificates/v1/types.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Vendor and project pages (read 2026-12-28):

- Amazon EKS User Guide: IAM roles for service accounts; Assign IAM roles to Kubernetes service accounts; Configure Pods to use a Kubernetes service account; Fetch signing keys to validate OIDC tokens; Learn how EKS Pod Identity grants pods access to AWS services; Understand how EKS Pod Identity works. Amazon EKS API Reference: AssumeRoleForPodIdentity
- Google Cloud: About Workload Identity Federation for GKE, `/kubernetes-engine/docs/concepts/workload-identity`
- Microsoft Learn: Use a Microsoft Entra Workload ID on Azure Kubernetes Service, `/azure/aks/workload-identity-overview`
- SPIFFE Concepts and SPIRE Concepts, spiffe.io; the `k8s_psat` server plugin page in the GitHub repository `spiffe/spire`, `main` branch

## Self-check questions

1. A pod has `automountServiceAccountToken: false`. Does it still have an identity? Name two ways in which a token for it can still be created.
2. The kubelet replaces the default token after about 48 minutes. Why is a copy of the old one still valid the next day?
3. You set `--service-account-max-token-expiration=24h` and leave everything else at its default. How long is an injected token valid?
4. Your service validates tokens offline. A pod is deleted because it was compromised. What does your service do with its token, and what are your two options to improve this?
5. Why must a new signing key be published before it is used, and for how long?
6. A token has a `node` claim and a `pod` claim, and the Node object has been deleted. Does the API server reject the token for that reason?
7. Somebody with the `edit` role in a namespace has no cloud account. Why might they still be able to read your cloud storage?
8. Why does a node need an extra RBAC permission for image pulls with service account tokens?

> [!success]- Answers
> 1. Yes. It runs as its ServiceAccount; only the automatic volume is missing. A token can come from a `serviceAccountToken` volume that you write in the Pod, or from a TokenRequest by anyone who may create `serviceaccounts/token`, for example with `kubectl create token`.
> 2. The API server extends exactly this kind of token to 365 days by default and marks the original deadline as `warnafter`. Renewal does not cancel earlier tokens. The old one ends when the Pod or the ServiceAccount is gone.
> 3. 365 days. The extension ignores the maximum. The request of 3607 s is below 24 hours, so it is not shortened and the marker still matches.
> 4. It accepts the token until `exp`, because it cannot see the deletion. Use TokenReview, or request shorter lifetimes for this audience.
> 5. Verifiers cache the key set. The API server allows caching for 3600 seconds, so a verifier may not know the new key for up to an hour. All API servers must have it as well.
> 6. No. For a token bound to a Pod, the node claim is informational. The token is rejected once the Pod object is gone, which usually follows the deletion of the Node.
> 7. The role can create Pods and tokens for any ServiceAccount in the namespace. If one of them is mapped to a cloud role, that person can use the cloud role through it.
> 8. The Pod does not mention the registry's audience. `NodeRestriction` lets a node request only audiences that its pods refer to, unless the node is authorized for `request-serviceaccounts-token-audience` on that audience.

**Next:** [[05 - Admission Control, Webhooks and CEL Policies]]
