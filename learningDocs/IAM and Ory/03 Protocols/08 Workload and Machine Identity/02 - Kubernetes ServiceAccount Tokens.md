#iam-ory #protocols #hydra

# Kubernetes ServiceAccount tokens

> [!abstract] What you will learn
> - What a Kubernetes ServiceAccount is and how its tokens evolved, from non-expiring Secrets to bound, audience-scoped, short-lived tokens from the TokenRequest API.
> - The claims in a bound token (`iss`, `sub`, `aud`, `exp`, `jti` and the `kubernetes.io` private claims that bind it to a Pod), read from a real k3s cluster.
> - Two ways a service can verify a token: the TokenReview API (online, sees revocation) and OIDC issuer discovery with the cluster's JSON Web Key Set (offline, does not).
> - What happens when the bound Pod is deleted: a captured run where TokenReview kept saying "authenticated" for about ten seconds because of the API server's token cache, while offline verification kept saying "valid" until expiry.
> - Why legacy Secret-based tokens are dangerous, and how Kubernetes now tracks and cleans them up.
> - How Ory Hydra can trust ServiceAccount tokens through the JWT bearer grant (RFC 7523), and the limits of that path in v26.2.0.

## The problem

A pod running the nightly billing job needs to call two things: the Kubernetes API (to read a ConfigMap) and the internal reports API at `api.example.com`. It should not carry a password or API key for either ([[01 - Machine Identity Basics]]). Kubernetes already knows exactly which pod this is and which ServiceAccount it runs as, so it can issue the pod a credential that says so. The questions are what that credential looks like, who can verify it, for how long it is valid, and what happens when the pod goes away.

## ServiceAccounts and their tokens

A ServiceAccount is a namespaced Kubernetes object that represents a workload identity. Its username in the API server is `system:serviceaccount:<namespace>:<name>`, and it belongs to the groups `system:serviceaccounts` and `system:serviceaccounts:<namespace>`. RBAC (role-based access control) bindings decide what it may do in the cluster.

Its credentials have gone through two designs:

| | Legacy Secret-based token | Bound token (TokenRequest API) |
|---|---|---|
| Where it comes from | A `Secret` of type `kubernetes.io/service-account-token`, filled in by the token controller | The `TokenRequest` subresource of the ServiceAccount, stable since v1.22 |
| Issuer (`iss`) | `kubernetes/serviceaccount` | The cluster's configured issuer URL |
| Expiry | **None** | Requested duration (the kubelet's projected tokens default to one hour; the API enforces a minimum of ten minutes) |
| Audience | None (accepted by the API server only) | Requested audiences, checked by the verifier |
| Bound to an object | The Secret | A Pod, Secret or Node (name and UID in the claims) |
| Delivered to pods | Mounted from the Secret (no longer automatic) | Projected volume, refreshed by the kubelet |

The admin guide summarises the change: TokenRequest gives "a time-bound token for that ServiceAccount", and it "superseded an earlier mechanism that added a volume based on a Secret, where the Secret represented the ServiceAccount for the Pod but did not expire" ([Kubernetes: Managing Service Accounts, TokenRequest API](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/#tokenrequest-api)).

### Binding

"ServiceAccount tokens can be bound to API objects that exist in the kube-apiserver. This can be used to tie the validity of a token to the existence of another API object." When a token is bound, "the object's `metadata.name` and `metadata.uid` are stored as extra 'private claims' in the issued JWT", and "If the referenced object no longer exists (or its `metadata.uid` does not match), the request will not be authenticated" ([Bound service account tokens](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/#bound-service-account-tokens)). A Pod-bound token therefore dies with its Pod, *when the API server checks it*.

### Projected volumes

Pods normally get their token through a projected volume. You can add your own, with a specific audience and lifetime, for a service other than the API server (the `volumes` section of the demo's Pod):

```yaml
volumes:
  - name: api-token
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: https://api.example.com
            expirationSeconds: 3600
```

"The kubelet proactively requests rotation for the token if it is older than 80% of its total time-to-live (TTL), or if the token is older than 24 hours", and "The application is responsible for reloading the token when it rotates" ([Configure Service Accounts for Pods, ServiceAccount token volume projection](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#serviceaccount-token-volume-projection)). An application that reads the file once at startup will start failing an hour later.

### Verifying a token outside the API server

```mermaid
sequenceDiagram
    participant P as "billing-job pod"
    participant R as "reports API"
    participant K as "kube-apiserver"
    P->>R: GET /reports (Authorization: Bearer SA token, aud api.example.com)
    alt TokenReview (online)
        R->>K: POST tokenreviews (token, audiences)
        K-->>R: authenticated, user, extra (pod name and UID)
    else OIDC discovery (offline)
        R->>K: GET /.well-known/openid-configuration and /openid/v1/jwks (cached)
        R->>R: verify signature, iss, aud, exp locally
    end
    R-->>P: 200 or 401
```

The Kubernetes documentation recommends TokenReview "because this method invalidates tokens that are bound to API objects such as Secrets, ServiceAccounts, Pods or Nodes when those objects are deleted", whereas with OIDC validation "your clients continue to treat the token as valid until the token reaches its expiration timestamp" ([Service Accounts, authenticating in your own code](https://kubernetes.io/docs/concepts/security/service-accounts/#authenticating-in-code)). The discovery documents are "designed to be OIDC compatible, but not strictly OIDC compliant", and access to them is controlled by the `system:service-account-issuer-discovery` ClusterRole, which administrators "may, additionally, choose to bind ... to `system:authenticated` or `system:unauthenticated`" ([Service account issuer discovery](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#service-account-issuer-discovery)).

## Seeing it: a throwaway k3s cluster

The demo starts a k3s server in a container (no kubelet, so Pods are accepted but never run; the token APIs do not need a running Pod), creates three ServiceAccounts and a Pod, then exercises every path. All quotes from the Kubernetes documentation above come from the `kubernetes/website` main branch, which describes v1.37; the cluster is v1.35.

`manifests.yaml` (abridged, and compacted into YAML flow style; the file in the demo folder is what ran):

```yaml
apiVersion: v1
kind: ServiceAccount
metadata: {name: billing-job, namespace: demo}
automountServiceAccountToken: false
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: reports-api, namespace: demo}     # may call TokenReview
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: nosy, namespace: demo}            # may not
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: reports-api-tokenreview}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: system:auth-delegator}
subjects: [{kind: ServiceAccount, name: reports-api, namespace: demo}]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: oidc-discovery-anonymous}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: system:service-account-issuer-discovery}
subjects: [{apiGroup: rbac.authorization.k8s.io, kind: Group, name: system:unauthenticated}]
---
# Pod billing-job with the projected volume shown above, and a legacy token Secret:
apiVersion: v1
kind: Secret
metadata:
  name: billing-job-legacy-token
  namespace: demo
  annotations: {kubernetes.io/service-account.name: billing-job}
type: kubernetes.io/service-account-token
```

`run.sh`:

- Starts `docker.io/rancher/k3s:v1.35.10-k3s1` with `server --disable-agent`, publishes the API on 127.0.0.1:20870 only, and passes `--kube-apiserver-arg=service-account-jwks-uri=https://127.0.0.1:20870/openid/v1/jwks`. Without that flag, the discovery document in this setup advertised the host's LAN address on port 6443.
- Copies the kubeconfig into a temporary directory. Every `kubectl` call goes through a helper that passes `--kubeconfig` explicitly and refuses to run unless that file points at 127.0.0.1:20870, so the script can never touch another cluster.
- Mints tokens with `kubectl create token`, calls TokenReview with `curl`, and verifies tokens offline with `jwtcheck.py` (RS256 in the Python standard library).
- Starts Hydra v26.2.0 on 127.0.0.1:20871 and 20872 for the last step.
- Removes the container and the temporary directory on exit.

It uses the `docker` CLI; rootless Podman users set `DOCKER_HOST` to the Podman socket.

> [!warning] Toy code
> `jwtcheck.py` exists to show each verification step. Use a maintained JWT library in real services ([[13 - JWT Validation and Attacks]]).

Output (k3s v1.35.10+k3s1, kubectl v1.37.0, Hydra built from the v26.2.0 tag, Python 3.13.5, rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in random UIDs, `jti` values, the signing key ID and modulus, timestamps, and Hydra's `expires_in` being 3599 instead of 3600):

```text
== 0. Cluster
  server v1.35.10+k3s1  kubectl v1.37.0
  namespace/demo created
  serviceaccount/billing-job created
  serviceaccount/reports-api created
  serviceaccount/nosy created
  clusterrolebinding.rbac.authorization.k8s.io/reports-api-tokenreview created
  clusterrolebinding.rbac.authorization.k8s.io/oidc-discovery-anonymous created
  pod/billing-job created
  secret/billing-job-legacy-token created
  pod phase: Pending (no kubelet in this cluster, so it never runs)

== 1. TokenRequest: a 10-minute token for billing-job, audience https://api.example.com, bound to its Pod
  header: {"alg": "RS256", "kid": "NXfh5Dh6C83eXwCFFTj46c-DKNOaqStdTMzi8x1VwbY"}
  claims: {
    "aud": [
      "https://api.example.com"
    ],
    "exp": "1795948379 (now+600s)",
    "iat": "1795947779 (now+0s)",
    "iss": "https://kubernetes.default.svc.cluster.local",
    "jti": "8d83a397-bb6f-469d-82bd-5d8f123ff6b0",
    "kubernetes.io": {
      "namespace": "demo",
      "pod": {
        "name": "billing-job",
        "uid": "fb65e660-cef2-4184-99d4-c3a6e3a5e967"
      },
      "serviceaccount": {
        "name": "billing-job",
        "uid": "030c1465-e7ae-4ed0-82ac-e350268ea8f9"
      }
    },
    "nbf": "1795947779 (now+0s)",
    "sub": "system:serviceaccount:demo:billing-job"
  }

== 2. TokenReview, called by reports-api with its own token
  audience https://api.example.com:
  {"authenticated": true, "user": {"username": "system:serviceaccount:demo:billing-job", "uid": "030c1465-e7ae-4ed0-82ac-e350268ea8f9", "groups": ["system:serviceaccounts", "system:serviceaccounts:demo", "system:authenticated"], "extra": {"authentication.kubernetes.io/credential-id": ["JTI=8d83a397-bb6f-469d-82bd-5d8f123ff6b0"], "authentication.kubernetes.io/pod-name": ["billing-job"], "authentication.kubernetes.io/pod-uid": ["fb65e660-cef2-4184-99d4-c3a6e3a5e967"]}}, "audiences": ["https://api.example.com"]}
  audience https://payroll.example.com:
  {"user": {}, "error": "[invalid bearer token, token audiences [\"https://api.example.com\"] is invalid for the target audiences [\"https://payroll.example.com\"]]"}
  the same review attempted by 'nosy', which has no RBAC permission for tokenreviews:
  HTTP 403 Forbidden - tokenreviews.authentication.k8s.io is forbidden: User "system:serviceaccount:demo:nosy" cannot create resource "tokenreviews" in API group "authentication.k8s.io" at the cluster scope

== 3. The cluster as an OIDC issuer: discovery and JWKS
  anonymous: HTTP 401 Unauthorized
  with reports-api's token:
  {"issuer": "https://kubernetes.default.svc.cluster.local", "jwks_uri": "https://127.0.0.1:20870/openid/v1/jwks", "response_types_supported": ["id_token"], "subject_types_supported": ["public"], "id_token_signing_alg_values_supported": ["RS256"]}
  jwks: [{'use': 'sig', 'kty': 'RSA', 'kid': 'NXfh5Dh6C83eXwCFFTj46c-DKNOaqStdTMzi8x1VwbY', 'alg': 'RS256', 'n': 'pS40ExqhRbj8...', 'e': 'AQAB'}]
  offline verification of the step-1 token by a service outside the cluster:
  PASS  kid found in JWKS
  PASS  alg is RS256
  PASS  signature
  PASS  iss == https://kubernetes.default.svc.cluster.local
  PASS  aud contains https://api.example.com
  PASS  not expired
  => offline verdict: VALID

== 4. Delete the Pod the token is bound to
  pod "billing-job" deleted from demo namespace
  TokenReview immediately:
  {"authenticated": true, "user": {"username": "system:serviceaccount:demo:billing-job", "uid": "030c1465-e7ae-4ed0-82ac-e350268ea8f9", "groups": ["system:serviceaccounts", "system:serviceaccounts:demo", "system:authenticated"], "extra": {"authentication.kubernetes.io/credential-id": ["JTI=8d83a397-bb6f-469d-82bd-5d8f123ff6b0"], "authentication.kubernetes.io/pod-name": ["billing-job"], "authentication.kubernetes.io/pod-uid": ["fb65e660-cef2-4184-99d4-c3a6e3a5e967"]}}, "audiences": ["https://api.example.com"]}
  TokenReview 11 s later:
  {"user": {}, "error": "[invalid bearer token, service account token has been invalidated]"}
  offline verification now:
  PASS  kid found in JWKS
  PASS  alg is RS256
  PASS  signature
  PASS  iss == https://kubernetes.default.svc.cluster.local
  PASS  aud contains https://api.example.com
  PASS  not expired
  => offline verdict: VALID

== 5. The legacy Secret-based token
  header: {"alg": "RS256", "kid": "NXfh5Dh6C83eXwCFFTj46c-DKNOaqStdTMzi8x1VwbY"}
  claims: {
    "iss": "kubernetes/serviceaccount",
    "kubernetes.io/serviceaccount/namespace": "demo",
    "kubernetes.io/serviceaccount/secret.name": "billing-job-legacy-token",
    "kubernetes.io/serviceaccount/service-account.name": "billing-job",
    "kubernetes.io/serviceaccount/service-account.uid": "030c1465-e7ae-4ed0-82ac-e350268ea8f9",
    "sub": "system:serviceaccount:demo:billing-job"
  }
  TokenReview (no audience requested):
  {"authenticated": true, "user": {"username": "system:serviceaccount:demo:billing-job", "uid": "030c1465-e7ae-4ed0-82ac-e350268ea8f9", "groups": ["system:serviceaccounts", "system:serviceaccounts:demo", "system:authenticated"]}, "audiences": ["https://kubernetes.default.svc.cluster.local", "k3s"]}
  Secret labels after the token was used against the API: {"kubernetes.io/legacy-token-last-used":"2026-11-29"}

== 6. Ory Hydra trusts billing-job's token through the JWT bearer grant (RFC 7523)
  POST /admin/trust/grants/jwt-bearer/issuers -> {"issuer": "https://kubernetes.default.svc.cluster.local", "subject": "system:serviceaccount:demo:billing-job", "scope": ["reports.read"]}
  assertion: a fresh ServiceAccount token with aud=http://127.0.0.1:20871/oauth2/token
  token response: {"access_token": "ory_at_KaxT9ytr1...", "expires_in": 3600, "scope": "reports.read", "token_type": "bearer"}
  introspection: {"active": true, "sub": "system:serviceaccount:demo:billing-job", "client_id": "billing-job", "scope": "reports.read", "aud": ["http://127.0.0.1:20871/oauth2/token"]}
  the same assertion again: {"error":"jti_known","error_description":"The jti was already used."}
  the step-1 token (audience https://api.example.com): invalid_grant - The JWT in 'assertion' request parameter MUST contain an 'aud' (audience) claim containing a value 'http://127.0.0.1:20871/oauth2/token' that identifies the authorization server as an intended audience.
```

### Reading the output

**The bound token.** `sub` is the ServiceAccount's username, `aud` is the one audience requested, `exp` is ten minutes away, and `jti` is a unique token ID. The `kubernetes.io` claim names the namespace, the ServiceAccount (with its UID) and the Pod (with its UID). The UIDs are what make binding work: a new Pod or ServiceAccount with the same name has a different UID.

**TokenReview.** `reports-api`, which is bound to `system:auth-delegator`, asked the API server about the token. The answer includes the username, groups and, in `extra`, the credential ID (`JTI=...`) and the bound Pod's name and UID, which a service can log or check. Asking for a different audience (`payroll.example.com`) failed, so a token minted for one service cannot be replayed to another that checks its audience. `nosy` could not call TokenReview at all (403): calling it is itself a permission.

**Discovery.** Anonymous access returned 401 even though the manifest bound the discovery role to `system:unauthenticated`: k3s runs the API server with anonymous authentication disabled, so unauthenticated requests never reach authorization. With a token, the discovery document shows the issuer and the `jwks_uri` set by the flag. An external verifier needs both reachable, or a published copy ([Kubernetes docs](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#service-account-issuer-discovery) describe `--service-account-jwks-uri` for exactly this). Offline verification passed all checks.

**Pod deletion and the ten-second window.** Immediately after the Pod was deleted, TokenReview still returned `authenticated: true`, with the deleted Pod's name in `extra`. Eleven seconds later it returned "service account token has been invalidated". The API server caches successful token authentications: `NewBuiltInAuthenticationOptions` sets `TokenSuccessCacheTTL: 10 * time.Second` (`pkg/kubeapiserver/options/authentication.go`, Kubernetes v1.35.0). Offline verification still said VALID, and will until `exp`.

**The legacy token.** No `exp`, no `aud`, issuer `kubernetes/serviceaccount`, and it authenticated (TokenReview reported the API server's default audiences, which in k3s include `k3s`). Using it set the label `kubernetes.io/legacy-token-last-used` on the Secret; that label drives the cleanup described below.

**Hydra.** After registering the cluster's public key as a trusted issuer for exactly one subject and scope, Hydra exchanged a ServiceAccount token (with `aud` set to Hydra's token URL) for a Hydra access token with scope `reports.read`. Replaying the same assertion failed with `jti_known`, and the step-1 token, whose audience was `api.example.com`, was rejected for its audience.

> [!info] Standard versus implementation
> The Kubernetes documentation says that when a Pod with a projected token is deleted, "the cluster invalidates that token immediately and a TokenReview immediately fails". On v1.35 with default flags, the captured TokenReview kept succeeding for up to the 10-second token success cache. Treat "immediately" as "within about ten seconds" for TokenReview, and "at `exp`" for offline verification.

## How it looks in Ory

Hydra v26.2.0 can accept ServiceAccount tokens through the JWT bearer authorization grant ([RFC 7523](https://www.rfc-editor.org/rfc/rfc7523)), configured with the trust API (`POST /admin/trust/grants/jwt-bearer/issuers`). From the demo and the v26.2.0 source and configuration schema:

| Aspect | Behaviour |
|---|---|
| Trust | One trust record per issuer, with a fixed `subject` (or `allow_any_subject`), allowed `scope`, a static public JWK and an `expires_at`. Hydra does not fetch the issuer's JWKS URL, so a cluster key rotation needs a new trust record |
| Audience | The assertion's `aud` must contain Hydra's token URL. RFC 7523 §3 requires that the server "MUST reject any JWT that does not contain its own identity as the intended audience" and permits the token endpoint URL as that value |
| Replay | `jti` is required by default and remembered, so each assertion works once (`oauth2.grant.jwt.jti_optional`, `iat_optional` and `max_ttl`, default 720h, tune this) |
| Client authentication | Hydra requires a client on the request; a public client with `token_endpoint_auth_method: none` and the jwt-bearer grant type works, as in the demo |
| Claims checked | Signature, `iss`, `sub`, `aud`, `exp`, `iat`, `jti`. The `kubernetes.io` claims (namespace, Pod) are not checked; the subject already pins the namespace and ServiceAccount |
| Resulting token | `sub` is the ServiceAccount username; the token's `aud` is copied from the assertion (the token URL), so resource servers should check scope rather than audience |

> [!warning] Trap: projected tokens and `jti` replay protection
> A pod's projected token file keeps the same value until the kubelet rotates it (at 80% of its lifetime). If the pod exchanges that same token with Hydra twice, the second call fails with `jti_known`. Exchange once per projected token and cache the Hydra access token for its lifetime, or mint a fresh token for each exchange with the TokenRequest API.

Hydra has no token exchange grant (RFC 8693) in v26.2.0, so this jwt-bearer path is the way to turn a platform token into a Hydra token ([[08 - Token Exchange]]). For services in the same cluster, the simpler choice is often to have the receiving service call TokenReview directly and skip Hydra.

## In the homelab

The homelab runs MicroK8s with Flux. Every pod there already gets a projected token for the API server. Two follow-ups are worth deciding in the capstone ([[09 - Running Ory on Kubernetes]], [[13 - Operating Identity in the Homelab]]): whether any Secrets of type `kubernetes.io/service-account-token` exist (a read-only `kubectl get secrets -A --field-selector type=kubernetes.io/service-account-token` against the real cluster, which is an action for you, not something this chapter ran), and whether any in-cluster service should accept ServiceAccount tokens for its own audience instead of a static key.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A service accepts tokens meant for another service | No audience check, or tokens minted for the API server's default audience |
| Calls start failing after about an hour | The application read the projected token once and never reloads it |
| A token from a deleted pod still works | Verifier uses offline validation; or TokenReview within the 10 s cache window |
| External verifier cannot fetch the JWKS | `jwks_uri` points at an internal address; or discovery not readable (anonymous auth disabled) |
| TokenReview returns 403 | The calling ServiceAccount lacks `system:auth-delegator` (or equivalent) |
| A token from years ago still works | Legacy Secret-based token with no expiry |
| Hydra returns `jti_known` intermittently | The same projected token exchanged more than once |
| Hydra rejects all tokens after a cluster upgrade | Service-account signing key rotated; trust record still has the old JWK |

## Debugging

- **Decode the token** (`jwtcheck.py decode`, or any JWT decoder) and compare `iss`, `aud`, `exp` and the bound Pod with what the verifier expects.
- **Ask the API server** with TokenReview; its `error` strings are specific (audience, invalidated, expired).
- **Fetch discovery and JWKS** from where the verifier runs, not from your laptop.
- **List legacy tokens** with a field selector on `type=kubernetes.io/service-account-token` and look at the `kubernetes.io/legacy-token-last-used` label.
- **Always pass `--kubeconfig` explicitly** in scripts so you never debug the wrong cluster.

## When to use which verification

| Verifier | Use | Why |
|---|---|---|
| In-cluster service, needs revocation on pod deletion | TokenReview | Sees binding and deletion (within the cache TTL) |
| External system that cannot reach the API server | OIDC discovery with a published JWKS, short token lifetimes | Offline; revocation only by expiry |
| An API that already trusts Hydra tokens | Exchange the ServiceAccount token at Hydra (jwt-bearer), then use Hydra's token | One token format at the API; scopes from the trust record |
| Cloud provider access from pods | The provider's workload identity federation with the cluster as OIDC issuer | Same mechanism as CI federation ([[03 - CI and CD Workload Identity Federation]]) |
| Anything | Never legacy Secret-based tokens | No expiry, no audience |

## Key takeaways

- Bound ServiceAccount tokens from the TokenRequest API have an issuer, an audience, an expiry, a `jti`, and the UIDs of the Pod and ServiceAccount they are bound to.
- The kubelet refreshes projected tokens at 80% of their lifetime; applications must reload the file.
- TokenReview sees binding and deletion, after a success cache of 10 seconds by default; offline verification only sees `exp`.
- Always request and check a specific audience; a token for one service should fail at another.
- Legacy Secret-based tokens never expire; Kubernetes now labels their last use and invalidates unused ones after a year by default.
- Hydra can trust ServiceAccount tokens via the jwt-bearer grant with a static JWK per issuer, a required `jti` and an audience equal to its token URL.

## Common misconceptions

- **"ServiceAccount tokens never expire."** Legacy ones do not; bound ones do.
- **"Deleting the pod instantly kills its token everywhere."** TokenReview takes up to the cache TTL; offline verifiers accept it until `exp`.
- **"Any service in the cluster can validate tokens with TokenReview."** The caller needs RBAC permission to create TokenReviews.
- **"The JWKS is public by default."** Access depends on RBAC and on whether anonymous authentication is enabled; k3s disables it.
- **"The pod name in the token is verified by everyone."** Only the API server checks binding claims; other verifiers must call TokenReview to benefit.

## Self-check questions

1. Name four claims in a bound token and what each is for.
2. Why did the TokenReview for `https://payroll.example.com` fail?
3. Explain the two different results after the Pod was deleted, and what causes each.
4. Why did anonymous discovery return 401 despite the ClusterRoleBinding to `system:unauthenticated`?
5. What makes the legacy token dangerous, and how does Kubernetes now limit it?
6. Why does a pod that exchanges its projected token with Hydra twice get `jti_known`, and how do you avoid it?

> [!success]- Answers
> 1. Any four: `iss` (which cluster issued it), `sub` (which ServiceAccount), `aud` (which service it is for), `exp` (when it stops working), `jti` (unique ID, for logging and replay checks), `kubernetes.io.pod.uid` (binding to one Pod), `kubernetes.io.serviceaccount.uid` (binding to one ServiceAccount).
> 2. The token's `aud` was only `https://api.example.com`, and TokenReview checks that the token's audiences match the requested ones.
> 3. TokenReview first succeeded because the API server caches successful authentications for 10 seconds, then failed once the cache expired and the binding check found the Pod gone. Offline verification kept succeeding because it checks only the signature, issuer, audience and `exp`; it cannot see the Pod.
> 4. k3s runs the API server with anonymous authentication disabled, so unauthenticated requests are rejected at authentication before RBAC is consulted.
> 5. It never expires and has no audience, so anyone who reads the Secret has a permanent credential. Kubernetes tracks its last use with a label and, since v1.29, invalidates auto-generated legacy tokens unused for a year by default and later purges them.
> 6. The projected file keeps the same token (same `jti`) until rotation, and Hydra rejects reused `jti` values. Exchange once per token and cache the Hydra token, or mint a fresh token per exchange with TokenRequest.

## Exercises

1. Add a second audience to the step-1 token (`--audience` twice) and show which TokenReviews pass. Discuss why multi-audience tokens weaken audience checks.
2. Change step 4 to poll TokenReview once a second after the deletion and record exactly when it flips. Then search `pkg/kubeapiserver/options/authentication.go` for how `TokenSuccessCacheTTL` is set: in v1.35.0 it has a default of 10 s and no command-line flag of its own, so what would you have to change to shorten it?
3. Rotate the cluster's service-account signing key (restart k3s with a new key file) and show Hydra rejecting new assertions until the trust record is replaced.
4. Write a tiny in-cluster reports API that calls TokenReview with its own audience and logs the Pod name from `extra`. What does it need in RBAC?

## What changed in your mental model?

Before: a ServiceAccount token is a static secret in a Secret. After: a modern ServiceAccount token is a short-lived, audience-scoped JWT bound to a Pod, issued by the cluster as an OIDC-style issuer. Who verifies it, and how, decides whether deletion revokes it in ten seconds or at expiry. Ory Hydra can trust these tokens through a static-key jwt-bearer grant with replay protection.

## Can you explain this to a teammate?

A teammate's external service validates ServiceAccount tokens offline with the cluster's JWKS and relies on "the token dies with the pod". Explain in two minutes, using step 4 of the output, why that is not true for their service and what to change.

## Red-team this design

> A cluster exposes `/openid/v1/jwks` to the internet. Pods mount tokens with the API server's default audience and a 24-hour lifetime. An external SaaS integration accepts any token whose signature verifies against that JWKS and whose `sub` starts with `system:serviceaccount:prod:`. Some old Secret-based tokens are still used by a cron job.

What can go wrong?

> [!success]- Discussion
> - **No audience separation**: any prod pod's API-server token is accepted by the SaaS, and the SaaS (or anyone who steals a token from it) can replay that token to the API server, since they share an audience. Use a dedicated audience per receiver.
> - **Prefix subject match**: every ServiceAccount in `prod`, including one created by an attacker with namespace access, is trusted. Match exact subjects.
> - **24-hour lifetime with offline verification**: a stolen token works for a day, even after the pod is deleted.
> - **Legacy tokens**: non-expiring credentials in Secrets; anyone who can read them once has permanent access. Migrate the cron job to projected tokens.
> - **Public JWKS** is fine on its own (public keys), but combined with the above it lets anyone verify and therefore probe which tokens are accepted.

## Common interview and system-design question

*"How should a service running in Kubernetes authenticate to an internal API, and how does the API validate it?"* A strong answer uses a projected ServiceAccount token with a dedicated audience and short lifetime, reloads the token file, and has the API validate either with TokenReview (in-cluster, binding-aware) or offline against the cluster's JWKS (external, with short lifetimes), always checking audience and exact subject. Strong candidates mention the token success cache, RBAC for TokenReview, legacy token cleanup, and options for converting the token to an authorization server's token (jwt-bearer at Hydra, or a cloud provider's federation).

## What to build next

Continue with [[03 - CI and CD Workload Identity Federation]], which applies the same "platform as issuer" idea to CI pipelines, using GitHub Actions' OIDC tokens. Then [[Lab 18 - Workload Identity]] combines both.

**Next:** [[03 - CI and CD Workload Identity Federation]]
