#kubernetes #security

# Authentication

> [!abstract] What you will learn
> - What an identity is in Kubernetes: four fields attached to one request, with no user object behind them.
> - The exact order in which v1.38.0 tries its authenticators, and why a bad credential is not the same as no credential.
> - What each authenticator writes into the username, UID, groups and extra fields.
> - How to configure external login with `AuthenticationConfiguration`: several issuers, claim mappings, and rules in CEL.
> - How anonymous access, bootstrap tokens, authenticating proxies and token webhooks work.
> - How impersonation works, and how constrained impersonation limits it.
> - Which credentials can be revoked, by what action, and how long the action takes to have effect.
> - How kubelets prove who they are, and how they check who is calling them.

## Summary

Every request to the API server passes authentication first. This step answers one question: who is calling? The answer is called the **user info**, and it has four parts: a username, a UID (a second, more stable identifier), a list of groups, and a map of extra values. Authentication does not decide what the caller may do. That is authorization, the next step ([[03 - Authorization and RBAC]]).

Kubernetes has two kinds of users. **Service accounts** are for programs, and they exist as objects in the API. **Normal users** are people or external systems, and they do not: the documentation says that Kubernetes "does not have objects which represent normal user accounts". A person exists for Kubernetes only while a request carries a credential that the API server accepts. You cannot list users, and you cannot delete one.

The API server holds a chain of authenticators. Each one looks for a kind of credential it understands, such as a client certificate or a bearer token. The first that succeeds ends the search. If one finds a credential and rejects it, and no other accepts it, the answer is HTTP 401. If no authenticator finds anything to check, the request can become anonymous.

Three facts explain most surprises:

1. **Identity is computed again for every request.** There is no session. But a successful token check is cached for 10 seconds.
2. **Groups come from the credential.** Changing a person's groups at the login provider changes nothing until a new token is issued.
3. **Most credentials cannot be revoked one by one.** A client certificate and an external login token are valid until they expire. Short lifetimes are the main protection.

This file describes Kubernetes v1.38.0.

## What an identity is

### The four fields

| Field | Meaning | Who uses it |
|---|---|---|
| `username` | The name of the caller | Authorization rules, audit log, admission |
| `uid` | An identifier that should change if a name is deleted and used again | Mostly the audit log and webhooks |
| `groups` | The names of the groups the caller belongs to | Authorization rules |
| `extra` | A map from a string to a list of strings, for example the name of the pod a token belongs to | Authorization webhooks, admission policies, audit log |

The documentation calls all these values "opaque to the authentication system": they get a meaning only when an authorizer reads them. The type is `user.Info`, in `staging/src/k8s.io/apiserver/pkg/authentication/user/user.go`.

A username is a plain string, so nothing prevents two authenticators from producing the same one. The API server treats both callers as the same user. This is why prefixes matter in the sections below.

### Reserved names

Names that start with `system:` belong to Kubernetes. These are the ones you will meet most often:

| Name | Kind | Meaning |
|---|---|---|
| `system:authenticated` | group | Added to every caller who authenticated successfully |
| `system:unauthenticated` | group | The only group of anonymous callers |
| `system:anonymous` | user | The anonymous caller |
| `system:masters` | group | Allowed everything, without looking at RBAC (role-based access control) |
| `system:serviceaccount:<namespace>:<name>` | user | A service account |
| `system:serviceaccounts`, `system:serviceaccounts:<namespace>` | group | All service accounts, and those of one namespace |
| `system:node:<name>`, `system:nodes` | user, group | A kubelet |
| `system:bootstrap:<token id>`, `system:bootstrappers` | user, group | A bootstrap token |

> [!warning] Nothing reserves these names for you
> An external login system that may assert any group can assert `system:masters`. Use a prefix, or a validation rule that rejects `system:`. Both are shown below.

### Why there is no User object

The page "Authentication mechanisms" states the consequence: Kubernetes has no user database, so to audit user access you must review the credentials of every configured authentication source. In return, a cluster can use whatever identity system an organisation already has. The price is that the API server cannot answer the question "who are my users?", and that removing a person is an action in another system.

## How the API server runs the chain

### Where it happens

Authentication is one filter in the HTTP handler chain, in `staging/src/k8s.io/apiserver/pkg/endpoints/filters/authentication.go`. The relevant order is: authentication, audit, impersonation, API Priority and Fairness, authorization. [[01 - The API Server Request Path]] covers the whole chain.

On success, the filter removes the `Authorization` header and the proxy headers from the request, so that later code and extension servers never see the credential. It stores the user info in the request context. On failure, it answers `401 Unauthorized`, and the response does not say why. The reason is only in the API server's log, in a line that starts with `Unable to authenticate the request`.

### The order in v1.38.0

> [!warning] The order is not a promise
> The page "Authenticating" says: "The API server does not guarantee the order authenticators run in." The order below is what v1.38.0 does (derived from `pkg/kubeapiserver/authenticator/config.go`). Use it to understand a problem. Do not build a design that depends on it.

```mermaid
flowchart TD
  R["Request"] --> L["1. Loopback token (the API server's own)"]
  L --> P["2. Request header (authenticating proxy)"]
  P --> X["3. X.509 client certificate"]
  X --> B["4. Bearer token in the Authorization header"]
  B --> W["5. Bearer token in a WebSocket subprotocol"]
  W --> Q{"Did any step succeed?"}
  Q -- "yes" --> G["Add group system:authenticated"]
  Q -- "no, and at least one error" --> E["401"]
  Q -- "no, and no error" --> A{"Anonymous access allowed for this path?"}
  A -- "yes" --> AN["system:anonymous"]
  A -- "no" --> E
```

Steps 4 and 5 share one list of token authenticators, tried in this order:

| Order | Token authenticator | Active when |
|---|---|---|
| a | Static token file | `--token-auth-file` is set |
| b | Service account token, old format | Service account keys are configured |
| c | Service account token, current format | Service account keys and an issuer are configured |
| d | Bootstrap token | `--enable-bootstrap-token-auth` is set |
| e | JWT, that is, external issuers | `--authentication-config` or `--oidc-issuer-url` with `--oidc-client-id` |
| f | Webhook | `--authentication-token-webhook-config-file` is set |

A JWT (JSON Web Token) is a signed JSON document with three base64url parts: header, payload and signature. The fields of the payload are called *claims*.

A few remarks on this order:

- **Local before remote.** The comments in the source give the rule: "local first, then remote". Checks that need no network come first.
- **Why JWT comes after service accounts.** A source comment explains it. Both verify JWTs. The service account authenticator simply rejects a token it does not know, while the external one may contact the provider to refresh its keys.
- **The loopback token** is a random token that the API server makes for its own client at start-up. It gives `system:apiserver` in group `system:masters` (`AuthorizeClientBearerToken` in `staging/src/k8s.io/apiserver/pkg/server/config.go`).
- **The WebSocket form** exists because a browser cannot set an `Authorization` header on a WebSocket. The token travels in a `Sec-WebSocket-Protocol` entry that starts with `base64url.bearer.authorization.k8s.io.`, and the client must offer at least one other subprotocol too.

### Three possible answers, not two

Each authenticator returns one of three results: **success**, **no opinion** ("I found nothing for me"), or **error** ("I found something for me, and it is bad"). The chain treats them as follows (derived from `request/union/union.go` and `config.go`):

- A success stops the chain. Errors from earlier authenticators are dropped.
- An error does not stop the chain. The next authenticator still gets its chance.
- If nobody succeeded, any error leads to 401. Anonymous access is not tried.
- If nobody succeeded and there was no error, the anonymous authenticator is asked.

The last two lines are the invariant that matters: **a bad credential never becomes an anonymous request.** If an expired token silently became `system:anonymous`, the client would get a confusing 403, or would even succeed with a different identity.

There is one case that looks like an exception. A header the bearer authenticator does not recognise counts as "nothing found". `Authorization: Basic ...` or a `Bearer` header with two spaces before the token is ignored, and the request can become anonymous. The two-space case adds a warning to the response. So a 403 that names `system:anonymous` usually means that your credential never arrived in a usable form.

### The token cache

The results of steps a to f are cached inside each API server, with the token and the requested audiences as the key (`staging/src/k8s.io/apiserver/pkg/authentication/token/cache/cached_token_authenticator.go`).

| Cache | Success | Failure | Configurable |
|---|---|---|---|
| Around all token authenticators | 10 s | not cached | No flag exists |
| Around the webhook only | 2 min | 2 min for a clear "not authenticated" answer; errors are not cached | `--authentication-token-webhook-cache-ttl` |

The key is a keyed hash with a random secret, so the cache does not hold tokens in clear text. Parallel requests with the same uncached token share one lookup. Client certificates are not cached: the chain is verified again for every request, also on an open connection.

The 10 seconds are a compromise. Without a cache, a busy controller would cause a signature check for each request. With a long one, a revoked token would live on. Remember the number: every revocation time for tokens in this file includes "plus up to 10 seconds".

### What each authenticator produces

This table is my summary of the source files named in Sources. Every row except the last also gets the group `system:authenticated`.

| Authenticator | Username | UID | Groups | Extra |
|---|---|---|---|---|
| Request header | First non-empty username header | UID header, only if configured | All values of the group headers | Headers with the extra prefix |
| X.509 | Common name (`CN`) | Subject attribute `1.3.6.1.4.1.57683.2`, if present | Every organization (`O`) | `authentication.kubernetes.io/credential-id`: `X509SHA256=<fingerprint>` |
| Static token file | Column 2 | Column 3 | Column 4 | none |
| Service account, old format | `system:serviceaccount:<ns>:<name>` | UID of the ServiceAccount | `system:serviceaccounts`, `system:serviceaccounts:<ns>` | none |
| Service account, current format | same | same | same | Credential ID `JTI=<id>`, and pod and node name and UID if the token is bound to them |
| Bootstrap token | `system:bootstrap:<token id>` | none | `system:bootstrappers` and the groups in the Secret | none |
| JWT | From the claim mapping | From the claim mapping | From the claim mapping | From the claim mapping, plus credential ID `JTI=<id>` if the token has a `jti` claim |
| Webhook | From the response | From the response | From the response | From the response |
| Anonymous | `system:anonymous` | none | `system:unauthenticated` | none |

The **credential ID** is useful in an investigation. It appears in the audit log, so you can find every request made with one certificate or one token, not just with one name ([[03 - Events, Audit Logs and Tracing]]).

### See the result yourself

The `SelfSubjectReview` API returns the user info of the caller. It is stable since v1.28, stores nothing, and every authenticated user may use it by default through the ClusterRole `system:basic-user`.

```bash
kubectl auth whoami -o yaml
```

It reports the identity after impersonation. The client side of credentials, that is, how kubectl picks and sends one, is in [[05 - kubectl and kubeconfig]].

## X.509 client certificates

A client certificate is presented during the TLS handshake ([[31 - TLS 1.3, Certificates and DTLS]]). The API server asks for one but does not insist, because other clients use tokens. The certificate is checked later, by the authenticator.

`--client-ca-file` names the certificate authorities (CAs) that are trusted for this purpose. The authenticator accepts a certificate if:

- it chains to one of these CAs,
- the current time is between `notBefore` and `notAfter`,
- its extended key usage allows client authentication,
- it has a common name. Without one, the authenticator has no opinion.

The common name becomes the username, and each organization becomes a group. A certificate with subject `CN=jane, O=shop-dev, O=oncall` is the user `jane` in two groups.

The UID attribute is optional. It needs the feature gate `AllowParsingUserUIDFromCertAuth` (beta, on by default). The usual LDAP attribute named `uid` is ignored: only the Kubernetes-specific object identifier counts.

**Why components use certificates.** The check needs no network and no stored state, so it works while the rest of the cluster is down. That suits the control plane and the kubelets.

**Why people should not.** The page "Authentication mechanisms" lists the reasons. A certificate cannot be revoked individually. The cluster keeps no list of the certificates it issued. The groups are fixed for its whole lifetime. The private key file cannot be protected by a password. And a load balancer that ends TLS in front of the API server breaks the method, because the certificate never arrives.

The CA file is watched and also re-read about once a minute, so adding or removing a CA needs no restart. Which CAs exist, who signs what, and how to renew are the subject of [[03 - Cluster PKI and Certificates]].

## Bearer tokens

A bearer token is a string that is sent as `Authorization: Bearer <token>`. Whoever holds it is the user. The sections below differ only in how the API server checks the string.

### Static token file

`--token-auth-file` points to a CSV file with at least three columns: token, username, UID, and optionally a quoted list of groups. The file is read once. Tokens in it never expire, and every change needs a restart of every API server. The documentation does not recommend it for production.

### Service account tokens in outline

A service account token is a JWT that the API server signs itself. The authenticator:

1. Reads the `iss` (issuer) claim before checking anything. If it is not one of the values of `--service-account-issuer`, it has no opinion.
2. Verifies the signature with the public keys from `--service-account-key-file`.
3. Compares the `aud` (audience) claim with `--api-audiences`. If that flag is unset, the accepted audiences are the issuers. An audience says for whom a token is meant.
4. Checks the time claims, with a tolerance of one minute.
5. Looks up the ServiceAccount, and compares its UID with the UID in the token.
6. If the token is bound to a Pod, a Secret or a Node, looks up that object too, and compares its UID.

Steps 5 and 6 are why these tokens, unlike other JWTs, can be invalidated early: the check depends on live objects. An object that is being deleted counts as gone 60 seconds after its `deletionTimestamp`.

The old format, stored in a Secret of type `kubernetes.io/service-account-token`, has no expiry. It is checked against the stored Secret, as long as `--service-account-lookup` keeps its default of `true`. Issuing, rotation, audiences and use outside the cluster are in [[04 - Service Accounts and Workload Identity]].

### Bootstrap tokens

A new node has no certificate yet, and it needs an identity to ask for one. A bootstrap token solves this: a short secret that an administrator can paste into a command. It has the form `[a-z0-9]{6}.[a-z0-9]{16}`. The part before the dot is the token ID, which is public. The part after it is the secret.

Each token is a Secret in `kube-system`:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: bootstrap-token-07401b
  namespace: kube-system
type: bootstrap.kubernetes.io/token
stringData:
  token-id: 07401b
  token-secret: f395accd246ae52d
  expiration: "2026-12-29T13:00:00Z"
  usage-bootstrap-authentication: "true"
  usage-bootstrap-signing: "true"
  auth-extra-groups: system:bootstrappers:worker
```

(The values are the documentation's published example. Never use them.)

The authenticator accepts a token only if all of this is true: the name of the Secret matches the token ID, the type is right, the Secret is not being deleted, the secret part matches, the expiration has not passed, and `usage-bootstrap-authentication` is `"true"`. Two details are easy to miss. A Secret without `expiration` never expires. An `expiration` that cannot be parsed counts as expired. Extra groups must start with `system:bootstrappers:`, so a bootstrap token cannot place itself in `system:masters`.

The authenticator is off unless `--enable-bootstrap-token-auth` is set. In `kube-controller-manager`, the controller `token-cleaner-controller` (alias `tokencleaner`) deletes expired tokens. It is off by default as well; without it, expired tokens are still rejected but remain as objects. kubeadm switches on both, and its tokens live for 24 hours by default.

The second usage, `signing`, is not authentication. It lets a new node verify the `cluster-info` ConfigMap, so that it can trust the cluster's CA before it has any credential. See [[02 - Building a Cluster with kubeadm]].

### Webhook token authentication

With `--authentication-token-webhook-config-file`, the API server asks another service. It sends a `TokenReview` object with the token in `spec.token`, and reads the user info from `status`:

```json
{
  "apiVersion": "authentication.k8s.io/v1",
  "kind": "TokenReview",
  "status": {
    "authenticated": true,
    "user": {
      "username": "jane@example.com",
      "uid": "42",
      "groups": ["developers"]
    }
  }
}
```

What to know when you run one:

- **Version.** The API server sends `authentication.k8s.io/v1beta1` unless you set `--authentication-token-webhook-version=v1`. The answer must have the same version as the question.
- **It is last in the chain.** In v1.38.0 it sees every token that the earlier authenticators did not accept, including expired service account tokens. Treat it as a system that handles credentials.
- **Retries.** Up to 5 attempts, with waits that start at 0.5 s and grow by a factor of 1.5: 0.5, 0.75, 1.125 and about 1.7 s, so about 4 s in total before jitter. Only transient errors are retried, for example a lost connection, HTTP 429 or an internal error. One shared lookup is limited to 30 s.
- **Outage.** If the service is down, its users get 401. Users of other methods are not affected.
- **Revocation.** The service decides at every question, so it can revoke a token. The caches add a delay of up to 2 minutes and 10 seconds with the default settings.

The API server also *serves* `TokenReview`. Other components use it to have the API server check a token for them. The kubelet does this, as shown below.

## External login: OIDC and structured configuration

### The idea

OpenID Connect (OIDC) is a login protocol on top of OAuth 2.0. A person logs in at an *identity provider*, which returns an **ID token**: a JWT signed by the provider. The client sends this token to the API server as a bearer token.

The API server never talks to the provider about a person. It fetches the provider's public keys, through a discovery document at `<issuer>/.well-known/openid-configuration`, and then checks tokens on its own. The documentation names the benefit, "a very scalable solution", and the cost: "The `id_token` can't be revoked".

Send the ID token, not the access token. Kubernetes is not an identity provider, and it has no login page. Getting the token is the task of the client.

### Flags or file

There are two ways to configure this, and you cannot combine them:

| | `--oidc-*` flags | `--authentication-config` file |
|---|---|---|
| Number of issuers | 1 | 0 to 64 |
| Audiences per issuer | 1 (`--oidc-client-id`) | Several |
| Mapping | One claim and a prefix, for username and groups | Claim and prefix, or a CEL expression; also UID and extra |
| Validation | `--oidc-required-claim key=value` | The same, and CEL rules on claims and on the final user |
| Username prefix when you set none | `<issuer URL>#`, except for the `email` claim | You must state it, even if it is empty |
| Signature algorithms | `RS256` unless `--oidc-signing-algs` is set | All supported ones |
| Change | Restart | Reloaded automatically |

CEL (Common Expression Language) is a small expression language without side effects, also used in admission policies.

The file format is `apiserver.config.k8s.io/v1`, kind `AuthenticationConfiguration`. It is a configuration file for the API server process, not an object you can apply. The feature is stable since v1.34, and its feature gate no longer exists in v1.38.0. The versions `v1beta1` and `v1alpha1` can still be read.

KEP-3331 gives the motivation: a set of flags that was "growing without bounds". It lists the open requests, such as several client IDs, usernames built from more than one claim, claims copied into the extra fields, and login only for members of certain groups. Each would have needed another flag. A versioned file with an expression language covers them all.

### The parts of a JWT entry

```yaml
# not-validated: configuration file for kube-apiserver, not a served API object
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
- issuer:
    url: https://login.example.com
    audiences:
    - kubernetes
  claimValidationRules:
  - expression: "claims.exp - claims.iat <= 3600"
    message: the token must not live longer than one hour
  - expression: "claims.?email_verified.orValue(false) == true"
    message: the email address must be verified
  claimMappings:
    username:
      expression: "'corp:' + claims.email"
    groups:
      expression: "has(claims.roles) ? claims.roles.map(r, 'corp:' + r) : []"
    uid:
      claim: sub
    extra:
    - key: example.com/tenant
      valueExpression: claims.tenant
  userValidationRules:
  - expression: "!user.username.startsWith('system:')"
    message: usernames must not use the system prefix
  - expression: "user.groups.all(g, !g.startsWith('system:'))"
    message: groups must not use the system prefix
```

**`issuer`** says whom to trust.

| Field | Rule |
|---|---|
| `url` | Required, `https`, no query, fragment or password. Must equal the `iss` claim. Unique in the file, and different from the service account issuers |
| `discoveryURL` | Optional. Use it when the discovery document is reachable at another address, for example inside the cluster. The `issuer` in the document must still equal `url`. Must differ from `url` and be unique |
| `certificateAuthority` | Optional. The CA certificates in PEM text, not a path. If unset, the CAs of the host are used |
| `audiences` | Required, at least one. The token's `aud` must contain at least one of them |
| `audienceMatchPolicy` | Must be `MatchAny` if there are several audiences |
| `egressSelectorType` | Optional: `controlplane` or `cluster`. Routes the traffic to this issuer through the API server's egress configuration. Feature gate `StructuredAuthenticationConfigurationEgressSelector`, beta, on by default |

**`claimValidationRules`** check the token. Each rule has either `claim` with `requiredValue`, or `expression` with an optional `message`. A rule with `claim` compares strings only.

**`claimMappings`** build the user info.

| Field | Form | If the claim is missing |
|---|---|---|
| `username` (required) | `claim` and `prefix`, or `expression` | 401 |
| `groups` | `claim` and `prefix`, or `expression`. The value may be a string or a list of strings | With `claim`: no groups. With `expression`: 401, unless the expression handles it |
| `uid` | `claim` or `expression` | 401, if configured |
| `extra` | A list of `key` and `valueExpression` | 401, unless the expression handles it |

Keys in `extra` must have a domain prefix, be lowercase and be unique. The domains `kubernetes.io` and `k8s.io` are reserved. Empty results are dropped.

**`userValidationRules`** check the finished user info, in a variable named `user`. They are the right place for rules that must hold however the mapping changes, such as "no `system:` names".

Expressions are compiled when the file is loaded, and a validation rule must have the type boolean at that point. The values in `claims` have no known type, so a rule such as `claims.?email_verified.orValue(true)` is refused with "must evaluate to bool". Comparing with `== true` fixes it.

### What is checked, in which order

For a token whose `iss` matches the entry (derived from `AuthenticateToken` in `plugin/pkg/authenticator/token/oidc/oidc.go`):

1. The signature, with a cached public key.
2. `iss` and `aud`.
3. `exp`: must not be in the past. There is no tolerance. `nbf` (not before), if present: may be up to 5 minutes in the future.
4. Claim mappings: username, groups, UID, extra.
5. Rules of the form `claim` and `requiredValue`.
6. Claim rules with expressions.
7. User rules.

Every failure gives 401. An evaluation error, for example a reference to a claim that does not exist, is a failure too. The rule's `message` goes to the API server log and not into the 401 response, so the caller learns nothing about the rules.

**Claims required by default.** The minimum token has `iss`, `aud`, `exp` and the claim used for the username. `sub`, `iat` and `nbf` are not required. No additional required claim is configured unless you add one. My first rule above uses `iat`, and therefore makes it required.

**The `email` special case.** With `username.claim: email`, a token is rejected if `email_verified` is present and not `true`. If it is absent, the token passes. With an expression that uses `claims.email`, the API server refuses the configuration unless `claims.email_verified` is used somewhere in the username expression, an extra expression or a claim rule. The rule above is stricter than the built-in behaviour: `orValue(false)` also rejects tokens without the claim.

**Distributed claims.** Some providers replace a long group list by a reference to a URL. The API server can follow it, but only with `groups.claim`. The documentation states that distributed claims do not work with CEL expressions.

> [!warning] Set the groups prefix yourself
> One list on the page "Authenticating" says that the default of `--oidc-groups-prefix` is `oidc:`. The generated reference of `kube-apiserver` shows no default, and v1.38.0 applies none. Without a prefix, a provider that puts `system:masters` into the groups claim creates a cluster administrator. Always set the prefix, or use `userValidationRules`.

### Keys, reloads and outages

**Start-up.** The API server starts even if a provider is unreachable. It retries discovery every 10 seconds. Until that succeeds, tokens of this issuer fail with `oidc: authenticator not initialized` in the log. This makes it possible to run the provider inside the same cluster. Keep another way in for the day it is down.

**Key rotation by the provider.** The public keys are cached and fetched again when a signature cannot be verified with a cached key, for example because the token names a new key ID. There is no timer (derived from `oidc/jwks.go` in go-oidc v3.22.0, the version vendored in v1.38.0). Two consequences follow. A provider can rotate keys at any time without action on your side. But a key that the provider *withdraws* stays in the cache until some token causes the next fetch. If a signing key was stolen, do not wait for that: change the content of the configuration file, which creates new authenticators with an empty key cache, or restart the API servers.

**Reload.** The API server watches the file and also looks at it every minute. If the content changed, it:

1. Parses and validates it. An invalid file is logged and ignored, and the old configuration stays active.
2. Builds the new authenticators and waits up to one minute until all issuers are reachable. If not, the old configuration stays, and it tries again later.
3. Switches over in one step.

> [!warning] The `anonymous` section cannot be reloaded
> If `anonymous` differs from the value at start-up, the entire new file is rejected, including any changes to `jwt`. The log says `changed from initial configuration file`. Change that section with a restart. Derived from `pkg/kubeapiserver/options/authentication.go`.

Replace the file atomically: write a temporary file next to it, then rename it. The documentation asks for this. In a cluster with several API servers, each one has its own file. Compare them with the metric `apiserver_authentication_config_controller_last_config_info`, which carries a hash of the content.

## Authenticating proxy

An authenticating proxy is a server in front of the API server that logs people in by any method, and passes their identity in HTTP headers. This is the way to connect systems that Kubernetes does not know.

The danger is obvious: anyone who can send such headers can be anyone. So the API server reads them only if the *direct client* presents a certificate signed by the CA in `--requestheader-client-ca-file`.

| Flag | Meaning |
|---|---|
| `--requestheader-client-ca-file` | CA for the proxy's certificate. Unset means the method is off |
| `--requestheader-allowed-names` | Accepted common names. Empty means every certificate of that CA |
| `--requestheader-username-headers` | Usually `X-Remote-User` |
| `--requestheader-group-headers` | Usually `X-Remote-Group` |
| `--requestheader-extra-headers-prefix` | Usually `X-Remote-Extra-` |
| `--requestheader-uid-headers` | `X-Remote-Uid`. Needs the gate `RemoteRequestHeaderUID` (beta, on by default in v1.38.0) |

> [!danger] Never use the same CA for the proxy and for clients
> If one CA signs both, every ordinary client certificate could be used to send identity headers. The documentation warns twice about it. If the two CA files share a certificate and `--requestheader-allowed-names` is empty, the API server refuses to start.

You use this mechanism even if you never set up a proxy. When the API server forwards a request to an extension API server, it plays the role of the proxy: it presents its front-proxy certificate and sends the user in `X-Remote-*` headers. See [[01 - API Aggregation and Other Extension Points]].

## Anonymous access

If no authenticator has anything to say, the request becomes `system:anonymous` in the group `system:unauthenticated`.

`--anonymous-auth` defaults to `true`. The documentation adds a condition: anonymous access is on by default only if an authorization mode other than `AlwaysAllow` is used. With RBAC, this is less open than it sounds. By default, unauthenticated callers may read only the endpoints in the ClusterRole `system:public-info-viewer`: `/healthz`, `/livez`, `/readyz` and `/version`. kubeadm adds one more: the ConfigMap `cluster-info` in `kube-public`.

The risk is a mistake in RBAC. KEP-4633 describes real clusters where `cluster-admin` was bound to `system:anonymous`. Switching anonymous access off entirely would break load balancers that probe the health endpoints without a credential. So the configuration file can limit it to certain paths:

```yaml
# not-validated: configuration file for kube-apiserver, not a served API object
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
anonymous:
  enabled: true
  conditions:
  - path: /livez
  - path: /readyz
  - path: /healthz
```

- The path must match exactly. There are no wildcards: `/livez` does not cover `/livez/etcd`.
- Any other request without a credential gets 401, whatever RBAC says.
- `conditions` with `enabled: false` is invalid.
- If the file has an `anonymous` section, the flag `--anonymous-auth` must not be set.
- This is stable since v1.34.

> [!warning] kubeadm needs one more path
> With only the health paths, `kubeadm join` with token discovery can no longer read `cluster-info` before it has a credential. KEP-4633 names the path for this case: `/api/v1/namespaces/kube-public/configmaps/cluster-info`.

The API server also treats anonymous clients less generously on the network: an HTTP/2 connection is closed after an anonymous or failed request, as a protection against floods (gate `UnauthenticatedHTTP2DOSMitigation`, beta, on by default).

## Impersonation

Impersonation lets an authenticated caller act as somebody else. The client adds headers, and the API server replaces the user info before authorization. An administrator uses it to test permissions, and a gateway uses it to pass on its users.

| Header | kubectl flag |
|---|---|
| `Impersonate-User` (required if any other is used) | `--as` |
| `Impersonate-Group` (repeatable) | `--as-group` |
| `Impersonate-Uid` | `--as-uid` |
| `Impersonate-Extra-<key>` | `--as-user-extra` |

The caller keeps nothing of its own rights. The request succeeds only if the *target* identity may do it.

A common mistake: `--as=jane` does not bring Jane's groups. Kubernetes cannot know them, because no user object exists. The result is `jane` in `system:authenticated` only. Service accounts are the exception, since their groups follow from their name.

The audit log records both identities, in `user` and `impersonatedUser`.

### The original form

The permission is the verb `impersonate` on `users`, `groups` or `serviceaccounts` in the core API group, and on `uids` or `userextras/<key>` in `authentication.k8s.io`. Each header value is a separate check. `resourceNames` can limit the values.

The weakness is that it is all or nothing: who may impersonate Jane may do everything that Jane may do.

### Constrained impersonation

The feature gate `ConstrainedImpersonation` is beta and on by default since v1.36. It splits the permission into two, and both are needed:

1. **Whom:** the verb `impersonate:<mode>` on the identity, in the API group `authentication.k8s.io`.
2. **For what:** the verb `impersonate-on:<mode>:<verb>` on the resource of the actual request.

| Mode | For targets that are | Can set groups, UID, extra |
|---|---|---|
| `user-info` | Neither a node nor a service account | Yes, but never the group `system:masters` |
| `serviceaccount` | Service accounts | No |
| `arbitrary-node` | Any node | No |
| `associated-node` | The node on which the caller's own pod runs. The caller must be a service account whose token names that node | No |

This allows a gateway to impersonate `jane@example.com`, but only to list and watch Pods in the namespace `shop`:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: impersonate-jane
rules:
- apiGroups: ["authentication.k8s.io"]
  resources: ["users"]
  resourceNames: ["jane@example.com"]
  verbs: ["impersonate:user-info"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: impersonate-read-pods
  namespace: shop
rules:
- apiGroups: [""]
  resources: ["pods"]
  verbs: ["impersonate-on:user-info:list", "impersonate-on:user-info:watch"]
```

Bind the first with a ClusterRoleBinding and the second with a RoleBinding in `shop`. The client sends the same headers as before.

A client that sends the right path itself needs no more than this. `kubectl` first asks the API which resources exist, and it does so with the same headers. If its discovery cache is empty, it also needs a ClusterRole with the verb `impersonate-on:user-info:get` on the `nonResourceURLs` `/api`, `/api/*`, `/apis` and `/apis/*` (derived from the filter; in a test for [[05 - Advanced Controller Design]], in `serviceaccount` mode, discovery was refused without such a rule).

Details that matter in practice (derived from `mode.go`, `cache.go` and `constrained_impersonation.go` in the impersonation filter):

- **The old permission still wins.** If the constrained checks fail, the API server tries the plain `impersonate` verb. A subject that still has it is not limited at all. To constrain somebody, you must also remove the old grant.
- **The two permissions are not linked to each other.** KEP-5284 points it out: if you may impersonate two users, and have two `impersonate-on` permissions, you may use every combination.
- **No wildcard for the target in `associated-node` mode.** Do not add `resourceNames` with a node name for `impersonate:associated-node`. The check is made for the name `*`, so such a rule never matches.
- **Results are cached for 10 seconds.** A removed permission can work for that long.
- **Audit.** The event contains `authenticationMetadata.impersonationConstraint` with the verb that allowed it. If the field is absent, the old form was used.

Who should have these permissions is a question for [[03 - Authorization and RBAC]].

## Kubelets

A kubelet is both a client and a server, and it needs an answer for each side.

### As a client of the API server

The kubelet uses a client certificate with the common name `system:node:<node name>` and the organization `system:nodes`. The name is not decoration. The Node authorizer and the admission plugin `NodeRestriction` read it to decide which objects this kubelet may touch ([[03 - Authorization and RBAC]]).

A new node gets this certificate through TLS bootstrap: the kubelet authenticates with a bootstrap token, creates a CertificateSigningRequest for the signer `kubernetes.io/kube-apiserver-client-kubelet`, waits for approval, and from then on uses the signed certificate. [[03 - Cluster PKI and Certificates]] follows this step by step, with rotation.

### As a server

The kubelet's own HTTPS port gives access to logs, metrics and command execution, so it authenticates its callers too. It uses the same library as the API server, with a shorter chain:

1. Client certificate, checked against `authentication.x509.clientCAFile`. The API server uses this way, with `--kubelet-client-certificate`.
2. Bearer token, if `authentication.webhook.enabled` is true. The kubelet sends the token to the API server in a `TokenReview` and caches the answer for 2 minutes by default. A monitoring system with a service account uses this way.
3. Anonymous, if `authentication.anonymous.enabled` is true.

> [!warning] The defaults depend on how the kubelet is started
> The page "Kubelet authentication/authorization" describes the defaults of the flags: anonymous access on, and authorization mode `AlwaysAllow`. With a configuration file the defaults are the opposite: anonymous off, webhook on, mode `Webhook`. Set the values explicitly. See [[12 - Cluster Hardening and Benchmarks]].

## Credential plugins on the client side

People should not paste tokens into files. client-go, the Go library in kubectl and many other tools, can run an external program that returns a credential in an `ExecCredential` object. The mechanism is stable since v1.22, and [[05 - kubectl and kubeconfig]] describes it in detail.

From the server's side, a plugin is invisible. It can return a token or a client certificate, and the API server needs an authenticator that accepts it:

| The plugin returns | The API server needs |
|---|---|
| An ID token from an OIDC provider | A `jwt` entry for the issuer |
| A token in a private format | A token webhook that understands it. The documentation says that almost all plugins need this |
| A short-lived client certificate | The issuing CA in `--client-ca-file` |

client-go keeps the credential until it expires or until the API server answers 401. This is why the 401 matters: it is the signal to fetch a new one. A server that turned an expired token into an anonymous request would break this.

## What can be revoked, and how fast

Revoking means making a credential useless before it expires.

| Credential | Can you revoke just this one? | How | Effect after |
|---|---|---|---|
| Client certificate | **No** | Wait for expiry. Or remove its CA from the trust file, which cuts off all certificates of that CA. Or remove the RBAC bindings of the user and its groups | CA: about a minute at most, once the file is changed on every API server |
| ID token (OIDC) | **No** | Wait for expiry. Workaround: a `userValidationRules` entry that rejects its `jti`, see below | Reload of the file, plus up to 10 s |
| Service account token, bound to a pod | Together with its pod | Delete the pod | When the Pod object is gone, or 60 s after its `deletionTimestamp`, plus up to 10 s |
| Service account token, not bound | Only together with all tokens of the account | Delete and re-create the ServiceAccount, which changes the UID | Up to 10 s |
| Service account token in a Secret | **Yes** | Delete the Secret | Up to 10 s |
| Bootstrap token | **Yes** | Delete the Secret | Up to 10 s |
| Webhook token | **Yes**, if the service supports it | Revoke it there | Up to 2 min 10 s |
| Static token | **Yes** | Edit the file and restart every API server | At the restart |
| Identity from a proxy | **Yes** | At the proxy | Depends on the proxy |

The times are my sums from the cache values above. They assume that the API server's own cache of objects is up to date, which normally takes well under a second.

Four points deserve attention:

**Removing the permissions often works when revoking does not.** If `jane` has a stolen certificate, delete her bindings. This fails for `system:masters`: the documentation says that rights through this group cannot be taken away by removing bindings. That is the strongest argument against issuing such certificates.

**A denylist for ID tokens.** KEP-3331 suggests this rule. It works because the API server copies `jti` into the user info:

```yaml
# not-validated: fragment of an AuthenticationConfiguration jwt entry
userValidationRules:
- expression: "!(user.extra[?'authentication.kubernetes.io/credential-id'][0].orValue('') in ['JTI=ea28ed49-2e11-4280-9ec5-bc3d1d84661a'])"
  message: this token has been revoked
```

The KEP itself says that this does not scale, and recommends short-lived tokens. It is an emergency tool.

**Running requests are not cut off.** Authentication happens when a request starts. An open watch, or a `kubectl exec` session, continues after the credential has expired or was revoked (derived from the filter). A watch without its own timeout ends after a random time between 30 and 60 minutes, because `--min-request-timeout` defaults to 1800 seconds.

**Why short lifetimes matter.** If a token lives for 15 minutes, a stolen copy is useful for at most 15 minutes, and nobody has to notice the theft. For a one-year certificate, the same accident is an incident with a CA rotation at its end. The lifetime is your worst-case reaction time when you do not react.

## Worked examples

> [!info] How these examples were built
> The requests, names, fingerprints and tokens are invented. The steps and results are derived from the v1.38.0 source files listed at the end. Nothing here was captured from a cluster.

### Example 1: a client certificate

Jane has a certificate with the subject `CN=jane, O=shop-dev`, signed by the cluster CA. The API server has the settings that kubeadm writes: a client CA and a separate front-proxy CA. She runs `kubectl get pods -n shop`.

1. During the TLS handshake the API server requests a client certificate. kubectl sends Jane's and proves that it has the private key. No trust decision happens yet.
2. The loopback authenticator finds no bearer token: no opinion.
3. The request header authenticator sees a certificate and verifies it against the front-proxy CA. This fails, so it returns an **error**. The chain keeps the error and goes on.
4. The X.509 authenticator verifies the same certificate against the client CA: chain, dates and key usage are right. **Success.** The error from step 3 is dropped.
5. The group `system:authenticated` is added. The user info is now:

```json
{
  "username": "jane",
  "groups": ["shop-dev", "system:authenticated"],
  "extra": {
    "authentication.kubernetes.io/credential-id": ["X509SHA256=3b1f...c9"]
  }
}
```

6. Authorization asks whether `jane`, or one of her two groups, may `list` `pods` in `shop`.

**What if the certificate expired one second ago?** Step 4 fails with an error as well. The bearer authenticator finds nothing. There are two errors and no success, so the answer is 401, although anonymous access is on. The log line contains `verifying certificate SN=..., SKID=..., AKID=... failed` and the reason. The serial number tells you which certificate it was.

### Example 2: a service account token

A pod `web-7d4b9-x2x` in `shop` runs as the service account `web`. Its process reads the mounted token and lists ConfigMaps. The decoded payload, shortened:

```json
{
  "iss": "https://kubernetes.default.svc.cluster.local",
  "aud": ["https://kubernetes.default.svc.cluster.local"],
  "sub": "system:serviceaccount:shop:web",
  "exp": 1829998800,
  "jti": "0d3c1c52-7f0e-4a55-9b0b-2f6f6f1f9a10",
  "kubernetes.io": {
    "namespace": "shop",
    "serviceaccount": {"name": "web", "uid": "a1..."},
    "pod": {"name": "web-7d4b9-x2x", "uid": "b2..."},
    "node": {"name": "node-1", "uid": "c3..."}
  }
}
```

1. There is no client certificate, so steps 2 and 3 of the chain have no opinion.
2. The bearer authenticator takes the token from the header. The cache has no entry for it.
3. The old-format authenticator expects the issuer `kubernetes/serviceaccount`: no opinion.
4. The current-format authenticator recognises the issuer. It verifies the signature, matches the audience, and checks the times.
5. It reads the ServiceAccount `shop/web` and the Pod `shop/web-7d4b9-x2x`, first from its local cache, then with a live request if they are missing there. Both UIDs match. The node is copied from the token without a lookup, because the token is bound to the pod.
6. The result is cached for 10 seconds:

```json
{
  "username": "system:serviceaccount:shop:web",
  "uid": "a1...",
  "groups": ["system:serviceaccounts", "system:serviceaccounts:shop", "system:authenticated"],
  "extra": {
    "authentication.kubernetes.io/credential-id": ["JTI=0d3c1c52-7f0e-4a55-9b0b-2f6f6f1f9a10"],
    "authentication.kubernetes.io/node-name": ["node-1"],
    "authentication.kubernetes.io/node-uid": ["c3..."],
    "authentication.kubernetes.io/pod-name": ["web-7d4b9-x2x"],
    "authentication.kubernetes.io/pod-uid": ["b2..."]
  }
}
```

**When does the token stop working after a delete?** The pod is deleted at 12:00:00 with a grace period of 30 seconds, so `deletionTimestamp` is 12:00:30.

- Normal case: the containers stop after 5 seconds and the Pod object is removed at 12:00:05. The lookup now fails. A cached success can last until 12:00:15.
- Slow case: a finalizer keeps the object. The token is refused from 12:00:30 + 60 s = 12:01:30. With the cache, at the latest from 12:01:40.

### Example 3: an OIDC token under structured configuration

The API server uses the configuration from "The parts of a JWT entry". Jane's credential plugin sends an ID token with this payload:

```json
{
  "iss": "https://login.example.com",
  "aud": "kubernetes",
  "sub": "7f3c",
  "email": "jane@example.com",
  "email_verified": true,
  "roles": ["shop-dev", "oncall"],
  "tenant": "payments",
  "iat": 1798462800,
  "exp": 1798463700,
  "jti": "ea28ed49-2e11-4280-9ec5-bc3d1d84661a"
}
```

1. The static token, service account and bootstrap authenticators have no opinion: the issuer is not theirs, and the string is not in the bootstrap format.
2. The JWT authenticator reads `iss`, before any verification, and selects the entry for `https://login.example.com`. With several entries, at most one ever verifies the token.
3. The signature is right. `aud` contains `kubernetes`. The time is before `exp`.
4. Mappings:

| Field | Expression or claim | Result |
|---|---|---|
| username | `'corp:' + claims.email` | `corp:jane@example.com` |
| groups | `claims.roles.map(r, 'corp:' + r)` | `corp:shop-dev`, `corp:oncall` |
| uid | `sub` | `7f3c` |
| extra | `claims.tenant` | `example.com/tenant: ["payments"]` |
| extra | automatic, from `jti` | `authentication.kubernetes.io/credential-id: ["JTI=ea28..."]` |

5. Claim rules: `exp - iat` = 1798463700 - 1798462800 = 900, and 900 <= 3600 is true. `email_verified` is `true`, so the second rule is true.
6. User rules: neither the username nor any group starts with `system:`. Both are true.
7. `system:authenticated` is added, and the result is cached for 10 seconds.

Now change one thing at a time:

| Change in the token | Result | Why |
|---|---|---|
| `aud` is `grafana` | 401 | The token is for another application |
| No `email_verified` | 401 | `orValue(false)` gives `false` |
| No `roles` | Success, without `corp:` groups | The expression handles it with `has()` |
| No `tenant` | 401 | `claims.tenant` is an error if the claim is missing. `claims.?tenant.orValue('')` would make it optional |
| `roles` contains `system:masters` | Success, group `corp:system:masters` | The prefix makes it harmless |
| `exp` was 2 seconds ago | 401, or success from the cache | A success cached before the expiry can be used for up to 10 s |

**Then Jane leaves the company** at 13:05, five minutes after the token was issued. The provider disables her account. The API server does not know, and her token works until 13:15. Then her plugin asks for a new one, and the provider refuses. The gap is the rest of the token's lifetime: here 10 minutes, plus at most 10 seconds.

### Example 4: counting impersonation checks

A gateway with only the constrained permissions sends `list pods` in `shop`, with `Impersonate-User: jane@example.com` and one `Impersonate-Group: shop-dev`.

| Check | Verb | Resource | Name | Namespace |
|---|---|---|---|---|
| 1 | `impersonate-on:user-info:list` | `pods` | | `shop` |
| 2 | `impersonate:user-info` | `users` | `jane@example.com` | |
| 3 | `impersonate:user-info` | `groups` | `shop-dev` | |
| 4 | `list` | `pods` | | `shop` |

Checks 1 to 3 are made for the gateway, check 4 for Jane. With the roles from the section above, check 3 fails, because the role covers only `users`. The API server then tries the old verb `impersonate`, fails again, and reports the first error. To fix it, add a rule for `groups` with `resourceNames: ["shop-dev"]`.

## Good practice

**Documented** advice, with the page it comes from:

- Use an external source such as OIDC for people. Client certificates and service account tokens are not suitable for many users ("Authentication mechanisms").
- Enable as few methods as possible, so that nobody keeps access through a forgotten one ("Authentication mechanisms").
- Keep ID tokens short-lived: "only a few minutes" ("Authenticating").
- Do not use `system:masters` after the cluster is set up, except as an emergency access ("Security Checklist").
- Do not share a bootstrap token among many clients if you use it to sign `cluster-info` ("Authenticating with Bootstrap Tokens").
- Do not reuse the CA for authenticating proxies ("Authenticating").

**Rule of thumb** advice, with the reason and a test:

- **Prefer the configuration file to the `--oidc-*` flags.** It can be changed without a restart, and it can reject `system:` names. Test: send a token from a test issuer entry whose groups contain `system:test`, and expect 401.
- **Prefix every external name.** Then a rule in RBAC shows where an identity comes from, and two sources cannot collide. Test: `kubectl auth whoami` shows the prefix.
- **Map the username from a claim that is never reused.** `sub` is stable, but hard to read. If you use an email address, put `sub` into `uid`, so that the audit log can tell two people with the same address apart. Test: find both values in an audit event.
- **Keep an emergency credential that does not need the identity provider,** stored offline and with an alert on its use. Test it twice a year, on every API server.
- **Limit anonymous access to the paths your probes use.** Test: a request without a credential to `/api` must give 401, not 403.
- **Put RBAC permissions on groups, not on people.** A person who leaves then disappears with the next token. Test: count the bindings that name single users.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `error: You must be logged in to the server (Unauthorized)` | 401. The credential is expired, not trusted or malformed | Check its dates and issuer; read the API server log |
| 403 that names `system:anonymous` | No usable credential arrived. The header was malformed, a proxy removed it, or a load balancer ended TLS and dropped the certificate | Check the client configuration and the path to the server; use TCP load balancing for client certificates |
| 401 on one of three API servers, now and then | The API servers have different configuration files, CA files or service account keys | Compare the files and the `last_config_info` hashes |
| All OIDC users get 401 after an API server restart, others work | The provider is unreachable, so the authenticator is not initialised | Restore the path to the issuer; use the emergency credential |
| A change to the configuration file has no effect | Invalid file, unreachable new issuer, or a change in `anonymous` | Read the log; see the reload metrics; restart if `anonymous` changed |
| The API server does not start after adding `--authentication-config` | An `--oidc-*` flag is still set, or `--anonymous-auth` is set and the file has an `anonymous` section | Remove the flags |
| Jane was added to a group and still gets 403 | Her token was issued before the change | Log in again |
| A Pod gets 401 after some time, a restart helps | The application read the token once and never again, while the file was renewed | Use a current client library, or re-read the file |
| `service account UID (...) does not match claim (...)` in the log | The ServiceAccount was deleted and created again | Restart the pods, so that they get new tokens |
| `token audiences [...] is invalid for the target audiences [...]` in the log | The token was requested for another service | Request one for the API server's audience |
| A user has more rights than expected | Two sources produce the same name, or the groups have no prefix | Add prefixes; compare the output of `kubectl auth whoami` |
| `kubeadm join` fails early, after hardening | Anonymous access to `cluster-info` is blocked | Add the path to the conditions |
| Constrained impersonation limits nobody | The subject still has the plain `impersonate` verb | Remove the old permission |

## Debugging

### From the outside to the inside

1. **Ask the server who you are.** `kubectl auth whoami`. A 401 here means that authentication failed. A name you did not expect means that another credential won.
2. **401 or 403?** 401 is this file. 403 means that authentication worked, or that you are anonymous. Continue in [[03 - Authorization and RBAC]].
3. **Look at the credential.** For a certificate, the subject, dates and issuer. For a JWT, the payload: `iss`, `aud`, `exp`, and the claims you map. Decode it locally: a token pasted into a website is a token given away.
4. **Read the log of the API server that answered.** The reason is only there.
5. **Compare the API servers.** Each has its own files and caches.

```bash
# Dates and subject of a client certificate
openssl x509 -in jane.crt -noout -subject -issuer -dates

# Payload of a JWT, decoded locally
python3 -c 'import sys,base64; p=sys.stdin.read().split(".")[1]; print(base64.urlsafe_b64decode(p+"="*(-len(p)%4)).decode())' < token.txt

# The user info the server computed
kubectl auth whoami -o yaml
```

### Messages in the API server log

| Text | Meaning |
|---|---|
| `invalid bearer token` | No token authenticator recognised the token. Often an unknown issuer |
| `service account token has expired` | Expired by more than a minute |
| `service account token has been invalidated` | The bound object is gone |
| `invalid signature, no keys found` | The token names a key ID that this API server does not have |
| `oidc: verify token: ...` | Signature, issuer, audience or expiry of an external token |
| `oidc: email not verified` | `email_verified` is not `true` |
| `oidc: required claim ... not present in ID token` | A `claim` rule failed |
| `validation expression '...' failed: ...` | A CEL rule returned false. The text after the colon is your `message` |
| `x509: subject with cn=... is not in the allowed list` | A proxy certificate with a name that is not in `--requestheader-allowed-names` |

In the audit log, a failed attempt has the response code 401 and a message such as `Authentication failed, attempted: bearer`. It contains no username, because none was established.

### Metrics

| Metric | Use |
|---|---|
| `authentication_attempts` by `result` | `error` is a rejected credential, `failure` is no credential |
| `authentication_token_cache_request_total` by `status` | Hit rate of the token cache |
| `apiserver_client_certificate_expiration_seconds` | Remaining lifetime of the client certificates in use |
| `apiserver_authentication_config_controller_automatic_reloads_total` | Successful and failed reloads |
| `apiserver_authentication_jwt_authenticator_latency_seconds` | Time per JWT check |
| `apiserver_authentication_jwt_authenticator_jwks_fetch_last_timestamp_seconds` | Last fetch of the provider's keys |
| `apiserver_impersonation_attempts_total` by `mode` | Shows who still uses `legacy` impersonation |

The reload counter and its timestamp are beta metrics. The others are alpha, and can change.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Default of `--oidc-groups-prefix` | "Authenticating", list of command line arguments: the default is `oidc:`. The `kube-apiserver` reference shows none | No prefix (`pkg/kubeapiserver/options/authentication.go`) | Set it yourself. See the warning above |
| Default of `--oidc-signing-algs` | "Authenticating" says `RS256` in one table and `RS512` in one list | `RS256` (same file) | Set the flag if your provider uses something else |
| Username prefix for `sub` | "Authenticating", same list: claims other than `sub` or `email` get a prefix. The table on the same page says: other than `email` | Only `email` is exempt, so `sub` gets `<issuer URL>#` (same file) | Write bindings for the prefixed name, or set `--oidc-username-prefix` |
| Type of the groups claim | "Authenticating": must be an array of strings | A single string works too (`oidc.go`); the flag reference agrees | A provider that sends one role as a string is fine |
| Accepted signature algorithms | Nine: RS, ES and PS variants | Also ML-DSA-44, -65 and -87 (`oidc.go`) | Post-quantum signatures are possible, but not documented for this use |
| Object identifier of the organization | "Authenticating": `2.5.6.4` | Go's certificate parser reads the standard attribute `2.5.4.10` | Use `O=` in your tool, and do not type the number from the page |
| `--service-account-key-file` unset | "Authenticating" and the reference: `--tls-private-key-file` is used | The API server refuses to start unless this flag or `--service-account-signing-endpoint` is set (`pkg/kubeapiserver/options/authentication.go`) | Always set it |
| `--authentication-config` with `--oidc-*` | The `kube-apiserver` reference: exclusive if the file configures JWT. "Authenticating": always | Always exclusive (same file) | Remove the flags even if the file only has `anonymous` |
| Reload of the configuration file | "Authenticating": the file can be changed while the API server runs | A change in `anonymous` rejects the whole new file (same file) | Restart for changes to `anonymous` |
| Deleting a pod | "Service Accounts": its token is invalid immediately. The administration page says 60 seconds after `deletionTimestamp`, if the object still exists | As the administration page says, plus the 10 s cache (`pkg/serviceaccount/claims.go`) | Plan for a short delay |
| State of `RemoteRequestHeaderUID` | Feature gate page: alpha, off | Beta, on since v1.33 (`staging/src/k8s.io/apiserver/pkg/features/kube_features.go`) | UID headers work as soon as you set the flag |
| State of `AllowParsingUserUIDFromCertAuth` | Feature gate page: alpha in v1.33, beta since v1.34 | Beta, on since v1.33 (same file) | No difference in v1.38 |
| Impersonating a service account of another namespace | "User Impersonation": the example puts the Role with `impersonate:serviceaccount` into `default`, for a service account in `production` | The check is made in the namespace of the *target* service account (`mode.go`) | Put that Role and its RoleBinding into `production` |
| Order of JWT checks | KEP-3331: claim rules first, then mappings | Mappings first (`oidc.go`) | Only the logged reason can differ |

## Checklist

- [ ] People log in through an external provider; nobody uses a personal client certificate every day
- [ ] ID tokens live for minutes, not days
- [ ] Every external username and group has a prefix, and `system:` is rejected
- [ ] `aud` is specific to this cluster
- [ ] No `--token-auth-file`
- [ ] No regular credential is in `system:masters`; the emergency one is stored safely and tested
- [ ] Anonymous access is limited to the paths you need
- [ ] The front-proxy CA is separate, and `--requestheader-allowed-names` is set
- [ ] Bootstrap tokens expire, and `tokencleaner` runs
- [ ] All API servers have the same authentication files
- [ ] Kubelets have anonymous access off and webhook authentication on, set explicitly
- [ ] The plain `impersonate` verb is granted to nobody who only needs the constrained form
- [ ] A written procedure exists for each kind of stolen credential

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Find your identities.** Goal: compare the user info of your administrator credential, of a pod, and of a request without a credential. Observe the groups and the extra values, and which part `kubectl auth whoami` cannot show for the last one.
2. **Watch a token die.** Goal: use the token of a running pod from outside, delete the pod, and keep sending requests. Observe how long the token still works, and explain the number.
3. **Break the reload.** Goal: with a configuration file in place, change `jwt` and `anonymous` in one edit. Observe the log and the reload metrics, then find the smallest change that is accepted.
4. **Limit an impersonator.** Goal: allow a service account to impersonate one user only for `list pods` in one namespace. Observe the audit field that shows which verb was used, and what changes when you add the old verb.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Authenticating, `/docs/reference/access-authn-authz/authentication/`
- Authenticating with Bootstrap Tokens, `/docs/reference/access-authn-authz/bootstrap-tokens/`
- User Impersonation, `/docs/reference/access-authn-authz/user-impersonation/`
- Kubelet authentication/authorization, `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- TLS bootstrapping, `/docs/reference/access-authn-authz/kubelet-tls-bootstrapping/`
- Managing Service Accounts, `/docs/reference/access-authn-authz/service-accounts-admin/`
- Service Accounts, `/docs/concepts/security/service-accounts/`
- Hardening Guide - Authentication Mechanisms, `/docs/concepts/security/hardening-guide/authentication-mechanisms/`
- Role Based Access Control Good Practices, `/docs/concepts/security/rbac-good-practices/`
- Security Checklist, `/docs/concepts/security/security-checklist/`
- Using RBAC Authorization, `/docs/reference/access-authn-authz/rbac/`
- kube-apiserver, `/docs/reference/command-line-tools-reference/kube-apiserver/`
- kube-apiserver Configuration (v1), `/docs/reference/config-api/apiserver-config.v1/`

KEPs:

- KEP-541: External credential providers
- KEP-1205: Bound Service Account Tokens
- KEP-3331: Structured authentication config
- KEP-4633: Only allow anonymous auth for configured endpoints
- KEP-5284: Constrained Impersonation

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubeapiserver/authenticator/config.go` (the chain and its order)
- `pkg/kubeapiserver/options/authentication.go` (flags, defaults, reload)
- `staging/src/k8s.io/apiserver/pkg/server/options/authentication.go` (request header options, webhook retry)
- `staging/src/k8s.io/apiserver/pkg/server/config.go` (filter order, loopback token)
- `staging/src/k8s.io/apiserver/pkg/endpoints/filters/authentication.go`, `authn_audit.go`, `metrics.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/filters/impersonation/`
- `staging/src/k8s.io/apiserver/pkg/authentication/request/` (`union`, `x509`, `headerrequest`, `bearertoken`, `websocket`, `anonymous`)
- `staging/src/k8s.io/apiserver/pkg/authentication/token/` (`cache`, `tokenfile`, `union`)
- `staging/src/k8s.io/apiserver/pkg/authentication/group/authenticated_group_adder.go`
- `staging/src/k8s.io/apiserver/pkg/authentication/authenticatorfactory/delegating.go`
- `staging/src/k8s.io/apiserver/pkg/apis/apiserver/v1/types.go` and `pkg/apis/apiserver/validation/validation.go` in the same module
- `staging/src/k8s.io/apiserver/plugin/pkg/authenticator/token/oidc/oidc.go` and `webhook/webhook.go`
- `vendor/github.com/coreos/go-oidc/v3/oidc/verify.go` and `jwks.go` (v3.22.0)
- `pkg/serviceaccount/jwt.go`, `claims.go`, `legacy.go`
- `plugin/pkg/auth/authenticator/token/bootstrap/bootstrap.go`
- `cmd/kube-controller-manager/app/bootstrap.go`
- `cmd/kubelet/app/auth.go`, `cmd/kubelet/app/options/options.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `staging/src/k8s.io/apiserver/pkg/features/kube_features.go`

## Self-check questions

1. A request carries an expired service account token, and anonymous access is on. Why is the answer 401, and not a request as `system:anonymous`?
2. A client sends a valid certificate for `jane` and a valid token for `corp:jane`. Who is the user in v1.38.0, and why should you not rely on it?
3. An administrator removes Jane from the group `oncall` at the identity provider. Her token lives for another 40 minutes. What can she do in the cluster now, and what could you do about it?
4. A mapping uses `claims.tenant`, and a new application issues tokens without that claim. What happens, and how do you make the claim optional?
5. You change the anonymous paths and add a second issuer in one edit of the configuration file. The new issuer does not work. Why?
6. A certificate of a former administrator with `O=system:masters` was copied. Why does removing RBAC bindings not help, and what does?
7. A webhook with default settings revokes a token at 10:00:00. Until when can it still be accepted?
8. A service account has `impersonate-on:user-info:list` on Pods and `impersonate:user-info` on the user `jane`. It also has an old ClusterRole with the verb `impersonate` on `users`. What can it do?

> [!success]- Answers
> 1. The service account authenticator recognises the issuer and returns an error. If nobody succeeds and there was an error, the anonymous authenticator is not asked. A bad credential must never turn into another identity, and clients need the 401 to fetch a new token.
> 2. `jane`, because the certificate authenticator runs before the token authenticators, and the first success ends the search. The documentation does not guarantee the order, so it can change.
> 3. Everything that `oncall` allows, until the token expires. The groups are inside the token. You can remove the RBAC binding of the group, which affects all members, or reject the token by its `jti` with a user validation rule.
> 4. The expression fails and the user gets 401. Use `claims.?tenant.orValue('')`: an empty value is dropped from the extra fields.
> 5. A change in `anonymous` makes the API server reject the whole new file at reload, so the old configuration stays active. Restart the API servers.
> 6. Members of `system:masters` are allowed everything without looking at RBAC. A single certificate cannot be revoked. Only its expiry, or removing its CA from the client CA file and issuing all other certificates again from a new CA, stops it.
> 7. Until about 10:02:10 at the latest: an answer that was given just before 10:00:00 stays 2 minutes in the webhook cache, and a hit at the last moment is kept 10 more seconds in the cache around all token authenticators.
> 8. Everything that `jane`, or any other user, may do. The constrained permission would limit it to listing Pods, but the API server falls back to the old verb, which has no such limit.

**Next:** [[03 - Authorization and RBAC]]
