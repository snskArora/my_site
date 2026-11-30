#argocd #api-server #rbac #multi-tenancy

# SSO in Argo CD

> [!abstract] What you will learn
> - The two ways Argo CD does single sign-on, the bundled Dex (`dex.config`) and a direct OIDC provider (`oidc.config`), and what each one costs and gives you.
> - What happens on the wire during an SSO login: the endpoints, the state cookie, PKCE, the token exchange and the cookie Argo CD finally sets.
> - Which scopes Argo CD requests, how group claims are obtained (in the ID token, from the userinfo endpoint, or through Dex), and why group changes can lag.
> - Exactly how a verified token becomes an RBAC subject and a list of groups: `federated_claims.user_id`, `sub`, and the `scopes` key in `argocd-rbac-cm`.
> - The audience check, refresh, logout and revocation behaviour you need to reason about session security.
> - How to debug login loops, verification errors, missing groups and "permission denied" for SSO users.

## The problem

Ravi runs Argo CD for twenty teams. He does not want twenty sets of local passwords in `argocd-cm`, he wants people to log in with the company identity provider (IdP, the system that holds user accounts and group memberships, such as Okta, Keycloak, Microsoft Entra ID or GitHub) and he wants access to follow group membership: when Asha joins the `payments` team in the IdP, she should be able to sync the payments applications, and when she leaves, she should lose that right. [[03 - Local Users, Accounts and API Tokens]] covered the accounts Argo CD manages itself. This chapter covers the other path, where Argo CD trusts an external IdP to say who someone is and which groups they belong to, and then maps that onto the RBAC rules from [[02 - The RBAC Model and Policy Language]].

The protocol underneath is OpenID Connect (OIDC, an identity layer on top of OAuth 2.0 in which the IdP returns a signed JSON Web Token, the ID token, describing the user). Argo CD is always an OIDC client. The only question is who it talks to: a Dex instance it ships with, or your IdP directly. This chapter stays at the level of concepts and mechanics. It does not walk through each IdP's console; the per-provider pages under `docs/operator-manual/user-management/` at v3.6.3 do that.

## Two ways to configure SSO

Both are keys in `argocd-cm`, and both need `url` set to the external base URL of Argo CD, because every redirect and callback address is derived from it (`util/settings/settings.go`, `RedirectURL`, `DexRedirectURL`).

| | Bundled Dex (`dex.config`) | Direct OIDC (`oidc.config`) |
|---|---|---|
| What runs | The `argocd-dex-server` Deployment runs Dex (an open-source OIDC provider that federates other IdPs through "connectors"; the v3.6.3 install manifests use `ghcr.io/dexidp/dex:v2.46.0`) | Nothing extra. `argocd-server` talks to your IdP |
| Upstream IdPs supported | Anything Dex has a connector for: OIDC, SAML 2.0 (an older XML-based single sign-on standard), LDAP, GitHub, GitLab, Microsoft and others | Only IdPs that speak OIDC |
| Issuer Argo CD verifies tokens against | Dex, at `<url>/api/dex` (`IssuerURL`) | The `issuer` in `oidc.config` |
| Callback registered at the upstream IdP | `<url>/api/dex/callback` (injected into the connector config automatically) | `<url>/auth/callback` |
| OAuth client ID Argo CD uses | `argo-cd` for the server, `argo-cd-cli` for the CLI (generated static clients) | `clientID`, and optionally `cliClientID` for the CLI |
| Scopes requested | `openid`, `profile`, `email`, `groups`, `federated:id` (fixed) | `requestedScopes`, default `openid`, `profile`, `email`, `groups` |
| RBAC subject | `federated_claims.user_id` (Dex's stable upstream user ID) | `sub`, unless the token happens to carry `federated_claims.user_id` |
| Groups | Whatever the Dex connector puts in `groups` (for the OIDC connector only with `insecureEnableGroups: true`), fixed until the next login | The `groups` claim (or another claim, see `scopes`), optionally fetched from the userinfo endpoint |
| Token refresh by the API server | No. When the Dex-issued ID token expires, the user logs in again (`docs/operator-manual/user-management/index.md`) | Yes, if the IdP returned a refresh token, within `users.session.duration` |
| OAuth 2.0 Token Exchange for CI (RFC 8693, swapping a CI platform's identity token for an Argo CD one) | Yes, through Dex's token endpoint | No |
| Extra moving part to operate | Yes: a pod, its TLS, and by default in-memory state | No |

> [!warning] Configuring both
> If both `dex.config` and `oidc.config` are set, `oidc.config` wins for logins and token verification: `IssuerURL`, `OAuth2ClientID` and the scope list all prefer it, and `updateSettingsFromConfigMap` deliberately ignores `dex.auth.connectorId` "When external OIDC is configured it takes precedence over Dex (see NewClientApp)". Dex still runs, because `argocd-dex-server` only checks that `dex.config` is non-empty. `argocd admin settings validate --group general` reports "Dex is configured" in that case, because it checks `dex.config` first. Configure one or the other.

### Choosing

The docs give the rule of thumb (`docs/operator-manual/user-management/index.md`, "SSO"): use Dex if your IdP does not speak OIDC (SAML, LDAP) or if you want a Dex connector feature such as mapping GitHub organisations and teams to groups; use `oidc.config` if you already have an OIDC provider where you manage users and groups. Two consequences of the code are worth adding:

- With Dex, Argo CD trusts Dex, and Dex trusts the upstream IdP. Dex runs with an in-memory store by default, so restarting it discards its signing keys and every session it issued. A durable `storage` block in `dex.config` (`kubernetes`, `postgres`, `etcd`, and `sqlite3` for single replicas) fixes that; it is passed through by `GenerateDexConfigYAML`.
- With direct OIDC, there is one less hop and one less pod, and the API server can refresh ID tokens. But the audience you configure is your only protection against tokens minted for other applications by the same IdP (see "The audience check").

## What happens during a login

```mermaid
sequenceDiagram
    participant B as "Browser"
    participant S as "argocd-server"
    participant D as "Dex (only with dex.config)"
    participant I as "Upstream IdP"
    B->>S: "GET /auth/login?return_url=..."
    S->>S: "check return_url against url and additionalUrls"
    S-->>B: "303 to authorize endpoint, sets argocd.oauthstate cookie"
    B->>D: "authorize (client_id argo-cd, scopes, state)"
    D-->>B: "redirect to connector"
    B->>I: "user authenticates"
    I-->>B: "redirect to /api/dex/callback"
    B->>S: "/api/dex/callback, proxied to Dex"
    D-->>B: "303 to /auth/callback?code=...&state=..."
    B->>S: "GET /auth/callback"
    S->>S: "verify state cookie, PKCE verifier if enabled"
    S->>D: "exchange code for tokens (via internal Dex address)"
    S->>S: "verify ID token signature, issuer, audience"
    S-->>B: "303 to return_url, sets argocd.token = raw ID token"
```

With `oidc.config` the Dex column disappears: the browser goes straight to the IdP's authorize endpoint and the IdP redirects straight to `/auth/callback`. Step by step (`util/oidc/oidc.go`):

1. **`HandleLogin`** reads the provider's discovery document (`/.well-known/openid-configuration`), rejects a `return_url` whose scheme and host do not match `url` or one of `additionalUrls` (HTTP 400 "Invalid redirect URL..."), and builds the authorization request. It adds the OIDC `claims` request parameter if `requestedIDTokenClaims` is set (a way to ask for specific claims in the ID token, OpenID Connect Core section 5.5), `domain_hint` if `domainHint` is set, a PKCE challenge if `enablePKCEAuthentication: true` (Proof Key for Code Exchange, RFC 7636, which binds the authorization code to the client that asked for it), and `connector_id` if `dex.auth.connectorId` names an existing Dex connector.
2. **The state cookie.** `generateAppState` creates a 24-character random nonce, then stores `nonce`, return URL and PKCE verifier, encrypted with a key derived from `server.secretkey`, in a cookie named `argocd.oauthstate` (`HttpOnly`, `SameSite=Lax`, five minutes, `Secure` when `url` is https). This protects the callback against login cross-site request forgery: a callback whose `state` does not match the cookie is refused.
3. **Grant type.** `InferGrantType` uses the authorization code flow if the provider lists `code` in `response_types_supported`, and falls back to the implicit flow otherwise. The implicit flow cannot use PKCE or refresh tokens; every mainstream IdP supports the code flow.
4. **`HandleCallback`** checks the state, exchanges the code (adding the PKCE verifier, and for Entra ID with `azure.useWorkloadIdentity` a federated client assertion instead of a client secret), takes `id_token` from the response, and verifies it with `provider.Verify`.
5. It then caches two things in Redis, both encrypted: the access token (used later to call the userinfo endpoint) and the whole OAuth token for refresh, with a time to live capped at `users.session.duration`. It clears any cached userinfo groups for that `sub` so the new login picks up fresh memberships.
6. Finally it sets the **raw ID token** as the `argocd.token` cookie and redirects to the return URL. From now on, every API call carries the IdP's ID token, and the API server verifies it on every request as described in [[03 - The API Server]]. Argo CD does not mint its own session token for SSO users.

The CLI (`argocd login <server> --sso`) runs the same dance from your laptop: it starts a temporary listener on `localhost:8085` (`--sso-port`), always uses the code flow with PKCE, uses `cliClientID` (or `argo-cd-cli` with Dex), adds `offline_access` if the provider advertises it, and stores the ID token and refresh token in its local config (`cmd/argocd/commands/login.go`, `oauth2Login`; `pkg/apiclient/apiclient.go`, `OIDCConfig`).

### The Dex wiring Argo CD generates

`argocd-dex-server` runs `argocd-dex rundex`, which watches the settings, renders `/tmp/dex.yaml` with `GenerateDexConfigYAML` (`util/dex/config.go`) and restarts the `dex serve` process whenever the rendered YAML changes ("dex config modified. restarting dex"). What it adds to your `dex.config`:

- `issuer: <url>/api/dex`. Users' browsers reach Dex through the API server, which reverse-proxies `/api/dex/` to `argocd-dex-server:5556` (`NewDexHTTPReverseProxy`). The API server itself talks to Dex on the internal address, not through the external load balancer (`DexRewriteURLRoundTripper`).
- Three static clients in front of yours: `argo-cd` (secret derived from `server.secretkey`: the first 40 characters of the base64url-encoded SHA-256 of it, computed independently by both sides in `DexOAuth2ClientSecret`), the public `argo-cd-cli` client (redirects `http://localhost` and `http://localhost:8085/auth/callback`), and a public `argo-cd-pkce` client.
- `redirectURI: <url>/api/dex/callback` on every connector of type `oidc`, `saml`, `microsoft`, `linkedin`, `gitlab`, `github`, `bitbucket-cloud`, `openshift`, `gitea`, `google` or `oauth` (`needsRedirectURI`), so you never set it yourself.
- `oauth2.skipApprovalScreen: true` unless you set it, `storage.type: memory` unless you set a type, and Dex's web, gRPC and telemetry listeners on ports 5556, 5557 and 5558.
- `$key` and `$secret:key` references replaced with Secret values (`ReplaceMapSecrets`), the same mechanism `oidc.config` uses: `$name` reads `argocd-secret`, `$other-secret:name` reads another Secret, which must carry the label `app.kubernetes.io/part-of: argocd`.

## Scopes, claims and groups

A scope is a word in the authorization request that asks the IdP for a set of claims (fields in the ID token). `openid` makes it an OIDC request; `profile` and `email` ask for name and email; `groups` is not standardised, but Okta, OneLogin and Microsoft honour it, as the docs note. When an IdP will not return groups for a scope, there are three other ways:

- **Request the claim explicitly** with `requestedIDTokenClaims`, for example `{"groups": {"essential": true}}`, which becomes the OIDC `claims` parameter (`AppendClaimsAuthenticationRequestParameter`).
- **Ask the userinfo endpoint** (the OIDC endpoint that returns claims about the user for a given access token). Set `enableUserInfoGroups: true` and `userInfoPath`, optionally `userInfoBaseURL` (defaults to the issuer) and `userInfoCacheExpiration`. On every authenticated request `SetGroupsClaimFromEndpoint` (`util/oidc/oidc.go`) calls `GetUserInfo` with the cached access token, refuses the result if its `sub` differs from the ID token's, and writes the returned `groups` into the request's claims. Results are cached, encrypted, until the ID token expires or for `userInfoCacheExpiration` if that is shorter. If the cached access token is missing, the request fails as `Unauthenticated` "invalid session".
- **Let Dex fetch them.** Dex's OIDC connector returns upstream groups only with `insecureEnableGroups: true` and a `groups` scope, and can read them from userinfo with `getUserInfo: true`. Dex's GitHub connector turns organisations and teams into groups.

Microsoft Entra ID has its own wrinkle: when a user is in more groups than fit in the token, Entra ID sends an "overage" claim instead of the list. With `oidc.config` `azure.enableUserGroupOverageClaim: true`, `SetGroupsClaimFromEndpoint` resolves it through Microsoft Graph, at a Graph endpoint that must be one of the known Microsoft hosts (`ValidateAzureGraphAPIEndpoint`). The userinfo path and the overage path are mutually exclusive; userinfo wins if both are configured.

> [!warning] `userInfoURL` in the docs is not a key
> The "Retrieving group claims when not in the token" example in `docs/operator-manual/user-management/index.md` at v3.6.3 sets `userInfoURL`. The `OIDCConfig` struct in `util/settings/settings.go` has no such field; the key is `userInfoBaseURL` (the URL without path). `userInfoURL` is silently ignored and the issuer URL is used instead. The code wins.

> [!danger] Group changes lag behind the IdP
> Groups live in the ID token. Removing Asha from `payments` in the IdP does not change a token she already holds. With Dex, the docs state that group information "is only refreshed at authentication time". With direct OIDC, the token is replaced only when it is refreshed or she logs in again, and userinfo groups are cached as described above. Keep ID token lifetimes short at the IdP, and treat "remove from group" as taking effect within one token lifetime, not instantly.

## From claims to RBAC

```mermaid
flowchart TB
    T["Verified claims"] --> U{"federated_claims.user_id set?"}
    U -->|"yes"| S1["subject = federated_claims.user_id"]
    U -->|"no"| S2["subject = sub"]
    T --> G["groups = values of every claim named in scopes, default groups"]
    S1 --> E["Casbin check: policy.default, then subject, with project role policies added"]
    S2 --> E
    G --> F{"group appears as first field of some g line?"}
    F -->|"yes"| E2["Casbin check with the group as subject"]
    F -->|"no"| X["group ignored"]
    E -->|"allow"| OK["allowed"]
    E2 -->|"allow"| OK
```

Every API call ends in `RBACPolicyEnforcer.EnforceClaims` (`server/rbacpolicy/rbacpolicy.go`). It turns claims into Casbin subjects like this:

1. **The subject** is `jwtutil.GetUserIdentifier(claims)` (`util/jwt/jwt.go`): `federated_claims.user_id` if present and non-empty, otherwise `sub`. Dex adds `federated_claims` when the `federated:id` scope is requested, which Argo CD always does with Dex (`common.DexFederatedScope`). Dex's own `sub` is an encoding of the upstream user ID and the connector ID; the v3.0 upgrade notes show one that base64-decodes to `example@argoproj.io` followed by `dex_conn_id`. Since v3.0, policies for Dex users name the upstream ID (for example `example@argoproj.io`), not that encoded `sub` (`docs/operator-manual/upgrading/2.14-3.0.md`).
2. **The groups** are the values of every claim listed in the `scopes` key of `argocd-rbac-cm`, default `[groups]` (`rbac.DefaultScopes`). A claim value can be a list or a single string (`GetScopeValues`). Despite its name, `scopes` lists claim names, not OAuth scopes: `scopes: '[groups, email]'` makes the user's email address act as one more group. AWS Cognito's `cognito:groups` works the same way (`TestEnforceAllPolicies`).
3. **The check order**: the default role, then the subject (including project role policies for project-scoped objects), then each group, and the first allow wins. Groups that never appear as the first field of a `g` line, in `policy.csv` or in an AppProject role's `groups` list, are skipped before Casbin is asked ("Prefilter user groups by groups defined in the model").

> [!warning] Bind groups with `g` lines
> Because of that prefilter, a rule written directly against a group, `p, my-org:team-alpha, applications, sync, my-project/*, allow`, grants nothing unless `my-org:team-alpha` also appears as the first field of some `g` line. The example in `docs/operator-manual/rbac.md` ("Using SSO Users/Groups") at v3.6.3 shows exactly such a line without a matching `g` line. Bind groups to roles (`g, my-org:team-alpha, role:team-alpha`) or list them in an AppProject role's `groups`, which generates the `g` lines for you. The policy language itself is in [[02 - The RBAC Model and Policy Language]], and project roles in [[01 - AppProjects]].

Three security consequences follow directly from this code:

- **Names collide across sources.** A group value is matched against the same `g` lines as local account names. The RBAC docs warn that an SSO user whose group is named like a local user (`sally`) inherits `sally`'s role bindings. Give local accounts policies directly, not roles, if both exist.
- **`federated_claims.user_id` is trusted wherever it appears.** `GetUserIdentifier` does not check the issuer. With direct OIDC, if your IdP lets users influence a custom claim called `federated_claims`, they choose their own RBAC subject. That is an IdP configuration problem, but it is worth knowing the claim name is special.
- **Whoever controls group membership in the IdP controls Argo CD.** If your IdP is an SCM where anyone can create an organisation, or self-service groups exist, a group name in `policy.csv` is only as safe as the process that creates that group. Prefer immutable group IDs where the IdP offers them.

## The audience check

An IdP signs tokens for many applications. The audience claim (`aud`) says which one a token is for, and Argo CD must refuse tokens meant for someone else. `provider.Verify` (`util/oidc/provider.go`):

- A token that has an `aud` claim must match one of `OAuth2AllowedAudiences`: `allowedAudiences` if set, otherwise `clientID` plus `cliClientID`. With Dex the list is `argo-cd` and `argo-cd-cli`.
- A token with no `aud` claim fails unless `skipAudienceCheckWhenTokenHasNoAudience: true` (default `false` since v2.6).
- Signature, issuer and expiry are checked by the go-oidc verifier. If verification fails with "failed to verify signature", the provider re-reads the discovery document and keys once and retries, which is how Argo CD survives a Dex restart that generated new keys (the code comment calls it a "HACK").

The docs' CI section warns that a too broad `allowedAudiences`, shared with other services, lets a token issued for another service log in to Argo CD, "a confused deputy attack". That matters most when you deliberately accept machine tokens from the same IdP (`docs/operator-manual/user-management/index.md`, "External OIDC ID token").

## Sessions, refresh and logout

- **Lifetime** is the ID token's `exp`, set by the IdP, or by Dex when Dex is the issuer. `users.session.duration` caps how long Argo CD keeps the refresh token cached.
- **Refresh** happens only with `oidc.config`. In `getClaims` (`server/server.go`), an expired ID token is refreshed using the cached refresh token, if the IdP issued one. With `refreshTokenThreshold` set, a token is also refreshed proactively when less than that remains. The new token is sent back to the browser as a `renew-token` header, which the gateway turns into a new cookie. The docs warn that the threshold must be shorter than the ID token lifetime, "or a new token will be requested on every request". Once the session exceeds `users.session.duration`, refresh stops and the user logs in again.
- **Logout** (`/auth/logout`, `server/logout/logout.go`) clears the cookies, adds the token's ID (`jti`, or `at_hash` for Dex tokens) to the revocation list in Redis until the token would have expired, and, for SSO tokens with `logoutURL` in `oidc.config`, redirects to the IdP's logout URL with `{{token}}` and `{{logoutRedirectURL}}` substituted. Without `logoutURL` the IdP session survives, so the next "Log in via SSO" signs the user straight back in.

## Example

Ravi's setup: Keycloak as a direct OIDC provider (Keycloak is an open-source IdP), the client secret in `argocd-secret`, groups in the ID token, `role:readonly` for everyone who logs in, and team groups bound to roles and to an AppProject role.

```yaml
# not-validated: ConfigMap and Secret fragments, values illustrative
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  url: https://argocd.example.com
  admin.enabled: "false"
  users.session.duration: "12h"
  oidc.config: |
    name: Keycloak
    issuer: https://sso.example.com/realms/example
    clientID: argocd
    clientSecret: $oidc.keycloak.clientSecret
    requestedScopes: ["openid", "profile", "email", "groups"]
    enablePKCEAuthentication: true
    logoutURL: https://sso.example.com/realms/example/protocol/openid-connect/logout?id_token_hint={{token}}&post_logout_redirect_uri={{logoutRedirectURL}}
    refreshTokenThreshold: 2m
---
apiVersion: v1
kind: Secret
metadata:
  name: argocd-secret
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-secret
    app.kubernetes.io/part-of: argocd
type: Opaque
stringData:
  oidc.keycloak.clientSecret: "replace-me"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-rbac-cm
    app.kubernetes.io/part-of: argocd
data:
  scopes: '[groups]'
  policy.default: role:readonly
  policy.csv: |
    g, platform-admins, role:admin
    p, role:payments-dev, applications, get, payments/*, allow
    p, role:payments-dev, applications, sync, payments/*, allow
    g, payments-devs, role:payments-dev
```

The same login through Dex with an upstream OIDC connector instead (only the relevant keys; `url` and labels as above):

```yaml
# not-validated: ConfigMap fragment
data:
  url: https://argocd.example.com
  dex.config: |
    storage:
      type: kubernetes
      config:
        inCluster: true
    connectors:
      - type: oidc
        id: keycloak
        name: Keycloak
        config:
          issuer: https://sso.example.com/realms/example
          clientID: argocd-dex
          clientSecret: $dex.keycloak.clientSecret
          insecureEnableGroups: true
          scopes: [openid, profile, email, groups]
```

With Dex, the redirect URI registered in Keycloak becomes `https://argocd.example.com/api/dex/callback`, and a policy that names an individual user names her upstream ID from `federated_claims.user_id`. The Kubernetes storage backend needs the extra Role and ClusterRole for `argocd-dex-server` listed in the docs' "Dex Storage Backend" section.

An AppProject role that lets the `payments-oncall` group sync, generating the `g` line itself:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/payments/*
  destinations:
    - server: https://kubernetes.default.svc
      namespace: payments-*
  roles:
    - name: oncall
      description: On-call engineers may sync payments applications
      policies:
        - p, proj:payments:oncall, applications, sync, payments/*, allow
      groups:
        - payments-oncall
```

And a small Python model of what `EnforceClaims` extracts from a token, useful for predicting the result before you log in:

```python
def rbac_identity(claims: dict, scopes=("groups",), g_lines=()):
    fed = claims.get("federated_claims")
    subject = fed.get("user_id") if isinstance(fed, dict) and fed.get("user_id") else claims.get("sub", "")
    groups = []
    for name in scopes:
        value = claims.get(name)
        if isinstance(value, list):
            groups += [v for v in value if isinstance(v, str)]
        elif isinstance(value, str):
            groups.append(value)
    bound = {line.split(",")[1].strip() for line in g_lines if line.startswith("g,")}
    considered = [g for g in groups if g in bound]
    return subject, groups, considered

claims = {"iss": "https://sso.example.com/realms/example", "sub": "f3a1",
          "email": "asha@example.com", "groups": ["payments-devs", "everyone"]}
print(rbac_identity(claims, g_lines=["g, payments-devs, role:payments-dev"]))
# ('f3a1', ['payments-devs', 'everyone'], ['payments-devs'])
```

> [!info] Built from
> `docs/operator-manual/user-management/index.md`, `docs/operator-manual/rbac.md`, `docs/operator-manual/argocd-cm.yaml` and `docs/operator-manual/argocd-rbac-cm.yaml` at v3.6.3; the Python mirrors `util/jwt/jwt.go` (`GetUserIdentifier`, `GetScopeValues`) and the group prefilter in `server/rbacpolicy/rbacpolicy.go` (`EnforceClaims`), but it treats every `g` line as user-defined and ignores project role `groups`. The Keycloak paths are Keycloak's usual realm URLs, shown for illustration.

## Under the hood

In the order the code runs:

1. **Settings.** `updateSettingsFromConfigMap` (`util/settings/settings.go`) loads `dex.config` and `oidc.config`; `oidcConfig()` replaces `$` secret references and unmarshals into `oidcConfig`, which embeds `OIDCConfig` plus `allowedAudiences` and `skipAudienceCheckWhenTokenHasNoAudience`. `IsDexConfigured` requires `url` and a non-empty `dex.config`; `IsSSOConfigured` is true for either.
2. **Dex process.** `cmd/argocd-dex/commands/argocd_dex.go`, `NewRunDexCommand`, writes `/tmp/dex.yaml` from `GenerateDexConfigYAML` and restarts `dex serve` when it changes.
3. **API server wiring.** `NewServer` and `Run` (`server/server.go`) create the session manager and `ssoClientApp` (`oidc.NewClientApp`). `NewClientApp` picks the Dex transport (internal address, `--dex-server`, default `argocd-dex-server:5556`) only when `dex.config` is set and `oidc.config` is not; otherwise it uses `OIDCTLSConfig` (with `rootCA`, and `oidc.tls.insecure.skip.verify`). `registerDexHandlers` mounts `/api/dex/`, `/auth/login` and `/auth/callback` when SSO is configured. `watchSettings` restarts the listeners when the Dex config, `dex.auth.connectorId`, `oidc.config`, `url` or `additionalUrls` change.
4. **Login.** `HandleLogin`, `generateAppState`, `InferGrantType`; then `HandleCallback`, `verifyAppState`, `oauth2Config.Exchange`, `provider.Verify`, `SetValueInEncryptedCache`, `httputil.SetTokenCookie`.
5. **Each request.** `Authenticate` calls `getClaims`, which calls `SessionManager.VerifyToken` (`util/session/sessionmanager.go`). For any issuer other than `argocd` it runs `prov.Verify`, checks the revocation list by `jti`, `uti` or the access-token hash, and returns the claims (or `iss: sso` for an expired token). `getClaims` then tries a refresh (`CheckAndRefreshToken`, `oidc.config` only), adds groups (`SetGroupsClaimFromEndpoint`) and returns.
6. **Authorization.** Service methods call `enf.EnforceErr`; `enforce` (`util/rbac/rbac.go`) tries `policy.default`, then calls `EnforceClaims`, which derives subject and groups as above. `rbacPolicyLoader` (`server/server.go`) reloads `scopes` whenever `argocd-rbac-cm` changes.
7. **Logout.** `server/logout/logout.go`, `ServeHTTP`, revokes and redirects.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| IdP shows "invalid redirect_uri" | The callback registered at the IdP does not match: Dex needs `<url>/api/dex/callback`, direct OIDC needs `<url>/auth/callback`; or `url` in `argocd-cm` is wrong (http vs https, port, path) | Register the exact URL derived from `url`, plus one per `additionalUrls` entry |
| HTTP 400 "Invalid redirect URL: the protocol and host (including port) must match..." | `return_url` does not match `url` or `additionalUrls` | Add the hostname users actually use to `additionalUrls` |
| "invalid state in 'argocd.token' cookie" or a missing `argocd.oauthstate` cookie on callback | More than five minutes between login and callback, the browser dropped the cookie (`Secure` cookie on an http hop, different host for login and callback) | Use one consistent https hostname end to end |
| "failed to verify the token" on callback, log "token verification failed for all audiences" | `aud` does not match `clientID`, `cliClientID` or `allowedAudiences` | Fix the audience at the IdP or list it in `allowedAudiences` |
| "failed to query provider" and x509 errors in `argocd-server` logs | The API server cannot reach the issuer or does not trust its certificate | Fix egress or DNS; add `rootCA` to `oidc.config`; skip verification only as a last resort |
| Login works, then every page says "permission denied" | Policy names `sub` (or the old Dex `sub`) while the subject is `federated_claims.user_id`, or the other way round; or the user's groups are not in the configured `scopes` claim | Check `argocd account get-user-info` and the denial message's `sub:` field; write policies against that |
| Group rule ignored | Group used only in `p` lines, never as the first field of a `g` line | Bind the group with `g, <group>, <role>` or AppProject role `groups` |
| `groups` empty for Dex OIDC connector | `insecureEnableGroups` not set, or `groups` not in the connector's `scopes` | Set both; add `getUserInfo: true` if the IdP only exposes groups there |
| Everybody logged out after `argocd-dex-server` restarts | Dex in-memory storage regenerated its signing keys | Configure a durable Dex `storage` backend |
| `Unauthenticated` "invalid session" with `enableUserInfoGroups` | Cached access token missing (Redis flushed) or userinfo `sub` mismatch | Log in again; check Redis and the userinfo endpoint |
| Large group lists break login with a cookie error | ID token larger than `ARGOCD_MAX_COOKIE_NUMBER` cookie chunks (default 20) | Reduce groups in the token (filter at the IdP), or raise the limit |
| SSO user removed from a group still has access | Groups are frozen in the current ID token | Shorten ID token lifetime; force logout |

## Debugging

- **Who does Argo CD think I am?** `argocd account get-user-info` prints `Logged In`, `Username`, `Issuer` and `Groups`. `Groups` is computed with the configured `scopes`. Careful: for SSO tokens, `Username` is the `email` claim when present (`util/session/sessionmanager.go`, `Username`), not the RBAC subject. The docs' token-exchange section tells you to copy `Username` into policies; that only works when the token has no `email`. The RBAC subject is printed in every denial: "permission denied: applications, sync, payments/api, sub: <subject>, iat: <time>".
- **Test a policy offline.** `argocd admin settings rbac can <subject-or-group> sync applications 'payments/api' --policy-file policy.csv` evaluates a single subject, so run it once for the user ID and once per group.
- **Validate config.** `argocd admin settings validate --group general` reports whether Dex or OIDC is configured and whether `url` is missing. `argocd-dex gendexcfg` (inside the Dex image) prints the rendered Dex config with client secrets masked.
- **Logs in `argocd-server`.** "Initializing OIDC provider (issuer: ...)", "OIDC supported scopes: [...]", "Performing authorization_code flow login: ...", "Web login successful" (with `username` and `claims` fields) or "Login failed", "Failed to verify session token: ...", "token is revoked, please re-login", "received error from dex: ..." (the proxy then redirects to `/login?has_sso_error=true`).
- **Logs in `argocd-dex-server`.** "dex config modified. restarting dex" and Dex's own connector errors. `dexserver.log.level` in `argocd-cmd-params-cm` sets the level of the `argocd-dex` wrapper (`ARGOCD_DEX_SERVER_LOGLEVEL`). Dex's own log level comes from `logger.level` in `dex.config`; if that is unset, `GenerateDexConfigYAML` derives it from the `ARGOCD_LOG_LEVEL` environment variable of the Dex container.
- **See the raw tokens.** Setting `ARGOCD_SSO_DEBUG=1` on `argocd-server` logs every HTTP exchange with the IdP and makes the callback render the ID token, refresh token and claims instead of redirecting. Use it only on a test instance: it shows live credentials in the browser.
- **Decode a token.** The `argocd.token` cookie is a JWT; decode its payload (base64url) to see `iss`, `aud`, `sub`, `groups` and `federated_claims`. If the token was split, join `argocd.token`, `argocd.token-1` and so on first.

## When to use Dex, direct OIDC or local accounts

| Situation | Choose | Why |
|---|---|---|
| IdP speaks OIDC and holds your groups | `oidc.config` | One hop fewer, refresh tokens, no extra pod |
| IdP speaks only SAML or LDAP | `dex.config` | Dex connectors translate them to OIDC |
| You want GitHub org/team membership as groups | `dex.config` with the GitHub connector | Dex maps orgs and teams to `groups` |
| CI jobs should authenticate with their platform's OIDC token | `dex.config` with token exchange | Token exchange needs Dex |
| Several IdPs at once (employees and contractors) | `dex.config` with several connectors | Direct OIDC supports one issuer |
| Tiny team, no IdP | Local accounts ([[03 - Local Users, Accounts and API Tokens]]) | No groups, but no dependency either |
| Automation calling the API | Project role tokens or account API tokens | SSO is for people; see [[03 - Local Users, Accounts and API Tokens]] |

## Sources

- `argo-cd` `docs/operator-manual/user-management/index.md` at v3.6.3
- `argo-cd` `docs/operator-manual/rbac.md` ("Using SSO Users/Groups", "Local Users/Accounts") at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/2.14-3.0.md` ("Changes to RBAC with Dex SSO Authentication") at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cm.yaml` and `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `util/settings/settings.go`, `OIDCConfig`, `oidcConfig`, `IsSSOConfigured`, `IsDexConfigured`, `IssuerURL`, `OAuth2ClientID`, `OAuth2AllowedAudiences`, `SkipAudienceCheckWhenTokenHasNoAudience`, `OIDCTLSConfig`, `RedirectURL`, `DexRedirectURL`, `DexOAuth2ClientSecret`, `updateSettingsFromConfigMap`, `ValidateAzureGraphAPIEndpoint`, at v3.6.3
- `argo-cd` `util/dex/config.go`, `GenerateDexConfigYAML`, `needsRedirectURI`, and `util/dex/dex.go`, `NewDexHTTPReverseProxy`, `DexRewriteURLRoundTripper`, at v3.6.3
- `argo-cd` `cmd/argocd-dex/commands/argocd_dex.go`, `NewRunDexCommand`, `NewGenDexConfigCommand`, at v3.6.3
- `argo-cd` `util/oidc/oidc.go`, `NewClientApp`, `getScopes`, `GetScopesOrDefault`, `HandleLogin`, `generateAppState`, `verifyAppState`, `isValidRedirectURL`, `HandleCallback`, `CheckAndRefreshToken`, `GetUpdatedOidcTokenFromCache`, `InferGrantType`, `SetGroupsClaimFromEndpoint`, `GetUserInfo`, at v3.6.3
- `argo-cd` `util/oidc/provider.go`, `Verify`, `verify`, at v3.6.3
- `argo-cd` `util/session/sessionmanager.go`, `VerifyToken`, `tokenUniqueID`, `Username`, `Groups`, at v3.6.3
- `argo-cd` `util/jwt/jwt.go`, `GetUserIdentifier`, `GetScopeValues`, at v3.6.3
- `argo-cd` `server/rbacpolicy/rbacpolicy.go`, `EnforceClaims`, and `server/rbacpolicy/rbacpolicy_test.go`, `TestEnforceAllPolicies`, at v3.6.3
- `argo-cd` `util/rbac/rbac.go`, `enforce`, `EnforceErr`, `DefaultScopes`, at v3.6.3
- `argo-cd` `server/server.go`, `registerDexHandlers`, `getClaims`, `rbacPolicyLoader`, at v3.6.3
- `argo-cd` `server/logout/logout.go`, `ServeHTTP`, `constructLogoutURL`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/login.go`, `oauth2Login`, and `pkg/apiclient/apiclient.go`, `OIDCConfig`, at v3.6.3
- `argo-cd` `common/common.go`, `StateCookieName`, `StateCookieMaxAge`, `DexFederatedScope`, `ArgoCDClientAppID`, `ArgoCDCLIClientAppID`, `DefaultDexServerAddr`, `EnvVarSSODebug`, at v3.6.3
- `argo-cd` `manifests/install.yaml` (Dex image) at v3.6.3
- OpenID Connect Core 1.0, section 5.5 (requesting claims with the `claims` parameter) and section 5.3 (UserInfo endpoint)
- RFC 7636 (PKCE), RFC 8693 (OAuth 2.0 Token Exchange)

## Key takeaways

- Argo CD is always an OIDC client. With `dex.config` it is a client of the bundled Dex, which federates your IdP; with `oidc.config` it is a client of your IdP. If both are set, `oidc.config` wins.
- After an SSO login the `argocd.token` cookie holds the IdP's raw ID token, verified on every request for signature, issuer, audience, expiry and revocation.
- The RBAC subject is `federated_claims.user_id` if present (always with Dex), otherwise `sub`. Groups are the values of the claims named in `scopes` in `argocd-rbac-cm`, default `[groups]`.
- A group counts only if it is the first field of some `g` line or listed in an AppProject role's `groups`.
- Groups are frozen in the token until refresh or re-login; Dex never refreshes for the web UI. Group removal is only as fast as the token lifetime.
- The audience check (`allowedAudiences`, defaulting to the client IDs) is what stops tokens for other apps from the same IdP. Keep it narrow.
- Dex defaults to in-memory storage: a restart logs everyone out. Give it durable storage in production.

## Common misconceptions

- **"`scopes` in `argocd-rbac-cm` is the list of OAuth scopes Argo CD requests."** It is the list of claim names whose values are treated as groups. Requested scopes come from `requestedScopes` (direct OIDC) or are fixed (Dex).
- **"Removing someone from an IdP group revokes their Argo CD access."** Not until their token is refreshed or they log in again.
- **"With Dex, policies should use the `sub` from the token."** Since v3.0 the subject is `federated_claims.user_id`; the Dex `sub` is an encoded value.
- **"`argocd account get-user-info` shows the RBAC subject."** For SSO tokens it shows `email` when present. The denial message's `sub:` field shows the subject.
- **"Logging out of Argo CD logs me out of the IdP."** Only if `logoutURL` is configured in `oidc.config`; otherwise the IdP session survives.
- **"`p, <group>, ...` is enough to grant a group a permission."** Only if the group also appears as the first field of a `g` line somewhere.

## Self-check questions

1. Both `dex.config` and `oidc.config` are set in `argocd-cm`. Which provider do users log in through, and does `argocd-dex-server` still run Dex?
2. Which callback URL must be registered at the upstream IdP when using Dex, and which when using `oidc.config`?
3. Asha's token has `sub: 8c2f`, `email: asha@example.com`, `groups: [payments-devs]`, and no `federated_claims`. `scopes` is `[groups, email]`. List the subject and the groups Argo CD considers, assuming `g, payments-devs, role:dev` exists and nothing mentions her email.
4. Why can a Dex restart log every user out, and what does Argo CD do internally to keep working afterwards?
5. What two settings decide whether a token with no `aud` claim, or a token with `aud: other-app`, is accepted?
6. Ravi removes Asha from `payments-devs` at 10:00. Her ID token expires at 10:45. With Dex, when does she lose the access that group gave her? With direct OIDC and a refresh token?

> [!success]- Answers
> 1. They log in through the provider in `oidc.config`: `IssuerURL`, the client ID and scopes prefer it, and `NewClientApp` uses the Dex transport only when `oidc.config` is empty. `argocd-dex-server` still renders a Dex config and runs Dex, because it only checks that `dex.config` is non-empty and `url` is set.
> 2. Dex: `<url>/api/dex/callback`, which Argo CD injects into the connector config. Direct OIDC: `<url>/auth/callback`.
> 3. Subject `8c2f` (no `federated_claims.user_id`, so `sub`). Groups extracted: `payments-devs` and `asha@example.com`. Considered: only `payments-devs`, because her email is not the first field of any `g` line.
> 4. Dex's default storage is memory, so its signing keys are regenerated on restart and tokens signed with the old keys no longer verify. When verification fails with "failed to verify signature", `providerImpl.verify` re-reads the discovery document and keys once and retries, so new logins work without restarting `argocd-server`. Old tokens still fail, so users log in again.
> 5. `skipAudienceCheckWhenTokenHasNoAudience` (default false, so no-`aud` tokens fail) and `allowedAudiences` (default `clientID` plus `cliClientID`; with Dex `argo-cd` and `argo-cd-cli`), which `aud: other-app` must match.
> 6. With Dex: at 10:45 when the token expires and she must log in again, at which point Dex reads her groups afresh. With direct OIDC and a refresh token: when the ID token is refreshed (on expiry, or earlier with `refreshTokenThreshold`), assuming the IdP issues the refreshed ID token with current groups; if groups come from userinfo, when the userinfo cache expires. In both cases not at 10:00.

## Exercises

1. Read `util/dex/config.go`, `GenerateDexConfigYAML`, and write down the full Dex config Argo CD would render for the Dex example in this chapter, including static clients and listeners. Compare with `argocd-dex gendexcfg` on your own cluster if you have one.
2. Read `util/oidc/oidc.go`, `HandleCallback`, and list every Redis key it writes, with its time to live. Then explain what breaks for a logged-in user if Redis is flushed, for both direct OIDC with `enableUserInfoGroups` and Dex.
3. Design `argocd-rbac-cm` for an organisation whose IdP puts groups in a claim called `roles` and whose group names may collide with local account names. Show the `scopes` value and the policy lines, and justify each.
4. Predict the result of `argocd admin settings rbac can my-org:team-alpha sync applications 'my-project/x'` against the `docs/operator-manual/rbac.md` example, and then explain why the answer differs for a real SSO user in that group calling the API.
5. Write a one-page runbook for "user removed from a group must lose access now", using only mechanisms present at v3.6.3 (token lifetime, logout and revocation, `policy.csv` changes).

## What changed in your mental model?

Before: SSO is a login button, and once it works, RBAC "just knows" the user's groups. After: a login hands Argo CD a signed token, and authorization is a pure function of that token's claims plus `argocd-rbac-cm`. Which claim is the subject, which claims count as groups and which groups are considered are three separate decisions in code, each of which can silently produce "permission denied" or, worse, too much access. And the token is a snapshot: whatever the IdP knew at login time is what Argo CD believes until the token is replaced.

## Can you explain this to a teammate?

A teammate says "we use Dex with GitHub, and I wrote `p, octocat, applications, sync, payments/*, allow` but it doesn't work". In two minutes, explain what the subject actually is for a Dex user, how to find it, why `get-user-info` might mislead them, and what a group-based policy would look like instead.

## Red-team this design

> Argo CD uses `oidc.config` against the company Okta tenant. To let CI jobs use the API, `allowedAudiences` is set to `["api://default"]`, the audience every internal service uses. `scopes` in `argocd-rbac-cm` is `[groups, email, preferred_username]` "so we can bind people by any name". Local accounts `deploy` and `ops` exist and are bound with `g, deploy, role:admin`. Okta lets employees create self-service groups. `logoutURL` is not set. ID tokens live 24 hours.

What can go wrong?

> [!success]- Discussion
> - **Shared audience:** any token Okta issues for any internal service with `aud: api://default` is accepted by Argo CD. Compromise any of those services and you can replay its users' tokens against Argo CD. Use an audience unique to Argo CD.
> - **`preferred_username` and `email` as groups:** if users can set their own `preferred_username`, a user can name themselves `deploy` and inherit `g, deploy, role:admin`. Even without that, mixing name claims into the group namespace collides with local account names. Keep `scopes` to group claims and give local accounts direct `p` lines.
> - **Self-service groups:** an employee creates a group named like one in `policy.csv` (for example `platform-admins`) and gains its role. Bind roles to group IDs the IdP controls, or restrict who can create groups.
> - **24-hour tokens:** removing someone from a group, or disabling them, takes up to a day to take effect in Argo CD. Shorten the lifetime and rely on refresh.
> - **No `logoutURL`:** logging out of Argo CD leaves the Okta session alive, so on a shared machine the next person clicks "Log in via Okta" and is signed in as the previous user.

## Common interview and system-design question

*"How would you integrate a GitOps platform with corporate SSO so that access follows team membership?"* A strong answer picks the protocol (OIDC, with a federating broker like Dex only when the IdP lacks OIDC or several IdPs must be combined), then follows the token: request the right scopes, make sure group claims arrive (in the token, via userinfo, or via the broker), verify signature, issuer and a narrow audience, and map a stable user ID and groups to roles with group-to-role bindings rather than per-user rules. It addresses staleness (group changes take effect at token refresh, so keep tokens short), logout (revoke locally and end the IdP session), name collisions between groups and local accounts, and who can create groups in the IdP. It keeps machines off SSO, using scoped tokens or token exchange instead.

## What to build next

Write the `argocd-rbac-cm` and AppProject roles for your own organisation's groups, then read [[05 - Applications in Any Namespace]], which changes the object names those policies match. For the full picture of how identities, projects and namespaces combine against a hostile tenant, continue to [[06 - Sync Impersonation and Multi-Tenant Designs]] and later [[05 - Threat Model - Multi-Tenant Argo CD]].

**Next:** [[05 - Applications in Any Namespace]]
