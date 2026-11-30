#argocd #api-server #rbac #secrets

# Local users, accounts and API tokens

> [!abstract] What you will learn
> - How local accounts are stored: which keys in `argocd-cm` and `argocd-secret` hold capabilities, enablement, password hashes and token lists, and how the built-in `admin` differs.
> - The two capabilities, `login` and `apiKey`, and what each lets an account obtain.
> - How the initial admin password is generated, how passwords are hashed, changed and reset, and why a password change revokes tokens.
> - How local login sessions, account API tokens and project role tokens are issued, verified on every request, renewed and revoked, at v3.6.3.
> - The login protections: per-user serialisation, timing padding, failure limits, and their limits.
> - What a token holder can do to its own account, and how to keep machine credentials contained.
> - How to debug "account ... does not have token with id", "token is revoked", disabled accounts and lockouts.

## The problem

Not every caller of Argo CD is a person with an SSO login. The CI pipeline that syncs `guestbook-staging` after a build needs a credential. A small team may have no identity provider at all. And on day one there is only the built-in `admin`. Argo CD therefore manages a small set of identities itself: local accounts (configured in `argocd-cm`) and project roles (configured in AppProjects). Both receive tokens that Argo CD signs and verifies on its own. Ravi needs to know where those credentials live, how long they are valid, what revokes them, and what a leaked one can do. The verification path itself is in [[03 - The API Server]]; the permissions the resulting subject gets are in [[02 - The RBAC Model and Policy Language]]; people with corporate logins belong in [[04 - SSO in Argo CD]].

## Accounts and where they live

`util/settings/accounts.go` reads accounts from two objects on every call (`GetAccounts`, `parseAccounts`):

| Data | `admin` | Any other account `<name>` | Object |
|---|---|---|---|
| Exists, with capabilities | Always; capabilities fixed to `login` | `accounts.<name>: apiKey, login` (comma-separated) | `argocd-cm` |
| Enabled | `admin.enabled` (default `true`) | `accounts.<name>.enabled` (default `true`) | `argocd-cm` |
| Password hash (bcrypt) | `admin.password` | `accounts.<name>.password` | `argocd-secret` |
| Password change time (RFC 3339) | `admin.passwordMtime` | `accounts.<name>.passwordMtime` | `argocd-secret` |
| Issued API tokens (JSON list of `{id, iat, exp}`) | `admin.tokens` | `accounts.<name>.tokens` | `argocd-secret` |

Details from the parser that matter in practice:

- An account exists as soon as any `accounts.<name>...` key exists in `argocd-cm`. Keys are split on `.`, so account names must not contain dots. Unknown capabilities are logged ("not supported account capability") and ignored.
- Usernames longer than 32 bytes cannot log in (`maxUsernameLength`).
- `admin` can never hold `apiKey`: its capabilities are hard-coded to `login` (`parseAdminAccount`), so `argocd account generate-token --account admin` fails with "account 'admin' does not have apiKey capability".
- A value that does not parse breaks more than one account. An invalid `accounts.<name>.enabled` (not a boolean) or an invalid `accounts.<name>.passwordMtime` makes `parseAccounts` return an error, and every local login and every local token verification fails until it is fixed. For `admin.passwordMtime` and `admin.enabled`, an unparsable value is ignored instead.
- The API server writes these keys itself when passwords change or tokens are issued (`saveAccount`), so a GitOps-managed `argocd-cm` or `argocd-secret` must not overwrite them ([[09 - Configuration Surfaces]]).

| Capability | Lets the account | Checked in |
|---|---|---|
| `login` | Obtain a session token with username and password (`SessionService.Create`) and use it | `VerifyUsernamePassword`, and `Parse` for `<name>:login` tokens |
| `apiKey` | Have API tokens issued for it (`AccountService.CreateToken`) and use them | `CreateToken`, and `Parse` for `<name>` and `<name>:apiKey` tokens |

An account with only `apiKey` has no usable password: it cannot log in, but its tokens work. That is the right shape for automation.

## The admin password

At startup, `InitializeSettings` (`util/settings/settings.go`) checks the admin account. If `admin` is enabled and has no password hash, it generates 16 characters from `0-9A-Za-z-` with `crypto/rand`, stores the bcrypt hash in `admin.password`, sets `admin.passwordMtime`, and writes the clear-text password to the `password` field of the Secret `argocd-initial-admin-secret`. `argocd admin initial-password -n argocd` reads it. The getting-started guide says to delete that Secret once the password is changed; it "serves no other purpose" and is recreated only if a new password must be generated. If `admin` is disabled, nothing is generated ("admin disabled").

Passwords are hashed with bcrypt at a cost of at least `bcrypt.DefaultCost` (`util/password/password.go`); `argocd account bcrypt` produces a compatible hash offline. Two ways to reset a forgotten admin password, from `docs/faq.md`: write a new hash into `admin.password` together with `admin.passwordMtime`, or delete both keys and restart `argocd-server` so a new random password is generated.

> [!warning] Write `passwordMtime` in RFC 3339
> The parser uses `time.Parse(time.RFC3339, ...)`. The FAQ's example sets it with `$(date +%FT%T%Z)`, which prints a zone abbreviation such as `UTC` and is not RFC 3339. For `admin` the value is then silently ignored, so tokens issued before the reset stay valid until the next API server start sets a fresh mtime. For any other account the same value breaks parsing of all accounts. Use `date -u +%FT%TZ`.

### Changing passwords

`AccountService.UpdatePassword` (`server/account/account.go`):

- **Your own, as a local user:** requires your current password (`VerifyUsernamePassword`, with all the login protections below). Project tokens are refused ("password can only be changed for local users").
- **Someone else's, as a local user:** requires `accounts, update` on that account name, and still *your* current password.
- **A local account's, as an SSO user:** requires `accounts, update`, and your SSO token must be at most 5 minutes old (`common.ChangePasswordSSOTokenMaxAge`), otherwise "SSO token is too old. Please use 'argocd relogin' to get a new token".
- The new password must match `passwordPattern` in `argocd-cm` (default `^.{8,32}$`, `common.PasswordPatten`).
- The new hash and a fresh `passwordMtime` are saved. Because `Parse` rejects any token issued before `passwordMtime`, **a password change revokes every session and every API token of that account**, not only sessions.

## Three kinds of Argo CD-issued tokens

All three are JWTs (JSON Web Tokens, signed JSON claims) signed with HS256 using `server.secretkey` from `argocd-secret` (32 random bytes generated at first start, `util.MakeSignature(32)`), with `iss: argocd`, `iat`, `nbf`, an optional `exp` and a `jti` (JWT ID). `SessionManager.Create` builds them; `SessionManager.Parse` verifies them.

| | Local session | Account API token | Project role token |
|---|---|---|---|
| Issued by | `SessionService.Create` (`POST /api/v1/session`, `argocd login`, the UI login form) | `AccountService.CreateToken` (`argocd account generate-token`) | `ProjectService.CreateToken` (`argocd proj role create-token`) |
| Who may issue | Anyone with the account's password, if it has `login` | The account itself, or anyone with `accounts, update` on it; the account needs `apiKey` | Anyone with `projects, update` on the project, or any member of one of the role's `groups` |
| `sub` | `<name>:login` | `<name>:apiKey` | `proj:<project>:<role>` |
| `jti` | Random UUID | Random UUID, or `--id` | Random UUID, or `--id` |
| Lifetime | `users.session.duration` (default 24h, `settings.UserSessionDuration`) | `--expires-in`, default `0s` = never expires | `--expires-in`, default never expires |
| Server-side record | None, except a revocation entry after logout | `accounts.<name>.tokens` in `argocd-secret` | `status.jwtTokensByRole.<role>.items` in the AppProject |
| RBAC subject | `<name>` | `<name>` | `proj:<project>:<role>` |
| Revoked by | Logout, password change, account disabled or deleted, losing `login` | Deleting it from the account, password change, account disabled or deleted, losing `apiKey` | Deleting it from the project (`delete-token`), deleting the project |
| All revoked by | Rotating `server.secretkey` | Same | Same |

### How each token is checked on every request

`VerifyToken` sends every `iss: argocd` token to `Parse`, which verifies the HMAC signature and the standard time claims, then branches on the subject:

```mermaid
flowchart TB
    T["Token with iss argocd"] --> SIG{"HS256 signature valid with server.secretkey, not expired?"}
    SIG -->|"no"| R["Rejected"]
    SIG -->|"yes"| PJ{"sub is proj:p:r?"}
    PJ -->|"yes"| PL{"project p exists and status.jwtTokensByRole[r] lists this jti (or this iat)?"}
    PL -->|"yes"| OK["Accepted, subject proj:p:r"]
    PL -->|"no"| R
    PJ -->|"no"| AC{"account exists, enabled, has the capability from the sub suffix?"}
    AC -->|"no"| R
    AC -->|"yes"| J{"jti present, not in revocation list, and for apiKey listed in accounts.name.tokens?"}
    J -->|"no"| R
    J -->|"yes"| PW{"iat after passwordMtime?"}
    PW -->|"no"| R
    PW -->|"yes"| RN{"login token with under 5 minutes left?"}
    RN -->|"yes"| NEW["Accepted, plus a renewed token with the same lifetime"]
    RN -->|"no"| OK2["Accepted, subject is the account name"]
```

Because these checks run on every request against live settings, disabling an account, removing a capability or deleting a token takes effect on the next request. A subject without a suffix is treated as `apiKey` (`GetSubjectAccountAndCapability`).

### Sessions: renewal and logout

A `login` token with less than 5 minutes left (`autoRegenerateTokenDuration`) is reissued by `Parse` with the same lifetime and a new `jti`; the API server sends it back as `renew-token` metadata and the REST gateway turns it into a new `argocd.token` cookie ([[03 - The API Server]]). An active UI session therefore never expires; an idle one expires after `users.session.duration`.

Logout (`/auth/logout`, used by the UI and by `argocd logout`) clears the cookie and, if the token has an `exp` in the future, calls `RevokeToken`: the `jti` is written to Redis as `revoked-token|<jti>` with a time-to-live until the token's expiry, and published on the `new-revoked-token` channel (`util/session/state.go`). Every API server adds published IDs immediately and resyncs the full list from Redis every 15 seconds. A token without `exp` is not added (there would be nothing to expire the entry), which is one more reason to give tokens expiry. `SessionService.Delete` (the gRPC logout) only returns an empty token; it revokes nothing.

Historic context: before v2.0.0, local session tokens never expired and logout did not revoke them (GHSA-86m4-q4hw-93p2, CVE-2021-26922); before 1.7.12 and 1.8.4, tokens kept working after the account was disabled or lost `login` (GHSA-9h6w-j7w4-jr52, CVE-2021-26921). Both checks are now part of `Parse`.

### Account API tokens

`CreateToken` runs `ensureHasAccountPermission(update, name)`, refuses an ID that already exists, requires the `apiKey` capability, signs `<name>:apiKey` with the requested expiry, and appends `{id, iat, exp}` to the account's token list in `argocd-secret`. The token string is returned once and never stored. `DeleteToken` removes the entry; `Parse` then fails with "account <name> does not have token with id <id>". `argocd account get --account ci-bot` lists the IDs, issue and expiry times.

> [!danger] An account always has access to itself
> `ensureHasAccountPermission` lets a caller act on its own account without any RBAC check when the token is Argo CD-issued ("account has always has access to itself"). This is what makes `argocd account generate-token` without `--account` work. It also means that **any valid token for an account with `apiKey` can create more tokens for that account, without expiry**, and delete its other tokens. A short `--expires-in` limits how long a token is useful to an honest pipeline, not how long a thief can keep access. Contain machine accounts with narrow RBAC, watch `accounts.<name>.tokens` for unexpected entries, and revoke by password change, by disabling the account, or by removing `apiKey`, which invalidate every token of the account at once.

### Project role tokens

`ProjectService.CreateToken` (`server/project/project.go`) validates the project, requires the role to exist, and allows the caller if they have `projects, update` on the project *or* if their token's groups (from `scopes`) include one of the role's `groups` (`jwtutil.IsMember`). It signs `proj:<project>:<role>`, records `{iat, exp, id}` under `status.jwtTokensByRole.<role>` (and mirrors it into the legacy `spec.roles[].jwtTokens` through `NormalizeJWTTokens`), and emits the event "<user> created token" on the AppProject.

Verification (`Parse`) looks the project up in the informer cache and calls `GetJWTToken(role, iat, jti)`, which matches by ID first and by issued-at second. Nothing else is checked: there is no revocation list, password time or capability for project tokens. Permissions come from the role's policies at request time, so changing the role's policies changes what existing tokens can do immediately ([[02 - The RBAC Model and Policy Language]] explains the evaluation, including that `policy.default` applies to project tokens as well).

`argocd proj role delete-token <project> <role> <issued-at>` deletes by issued-at in Unix seconds (the CLI parses the third argument as an integer and sends it as `iat`); `argocd proj role list-tokens` or `argocd proj role get` show it. The server returns success without changing anything if the role or the token is not found, so check the token list afterwards.

Project tokens were also the subject of GHSA-786q-9hcg-v9ff (CVE-2025-55190, critical): the detailed-project API returned project-scoped repository credentials to any caller with `projects, get`, including project tokens, which every role gets for its own project. Fixed in v3.1.2, v3.0.14, v2.14.16 and v2.13.9; `GetDetailedProject` now returns `repo.Normalize().Sanitized()` and `cluster.Sanitized()`.

## Login protections

`VerifyUsernamePassword` (`util/session/sessionmanager.go`), behind the concurrent-login limiter of `SessionService.Create` (`ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT`, default 50 per installation, divided across `ARGOCD_API_SERVER_REPLICAS`):

1. Serialises attempts for the same username with one of 256 striped mutexes (`lockUser`). This is the fix for GHSA-4439-h7jw-5cjj (CVE-2025-61560, high): concurrent requests used to read the failure count before any of them incremented it, so a burst could exceed the limit. Fixed in 3.6.0-rc2, 3.5.4, 3.4.10 and 3.3.15.
2. Rejects blank passwords and usernames over 32 bytes.
3. Pads the response to a random 0.5 to 1 second, measured from the start of the attempt, against timing-based user enumeration.
4. Refuses with the generic "Invalid username or password" if the user has `ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT` (default 5) failures within `ARGOCD_SESSION_FAILURE_WINDOW_SECONDS` (default 300).
5. For unknown users, records a failure and hashes a dummy password so the response takes as long as a real check.
6. Checks the bcrypt hash, then that the account is enabled and has `login`, and clears the failure entry on success.

The failure counts live in memory in each API server process (`userStateStorage.attempts`), not in Redis. Each replica counts on its own, and a restart forgets everything. The map is capped at `ARGOCD_SESSION_MAX_CACHE_SIZE` entries (default 10000 in code; the user-management doc says 1000); when full, a random entry other than `admin` and the current user is evicted (`pickRandomNonAdminLoginFailure`), the counter to the cache-overflow bypass in GHSA-2vgg-9h6w-m454 (CVE-2024-21662). With the window set to 0, the doc says logins are rejected "after 10 consecutive logon failures"; the code applies the same maximum count (default 5) with no expiry, and old entries are never aged out. SSO logins do not pass through any of this; they are rate-limited, if at all, by the identity provider.

## Example

Ravi creates a CI account with only `apiKey`, gives it direct policies, and issues a 30-day token, and gives Asha's CI a project token.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  admin.enabled: "false"
  accounts.ci-bot: apiKey
  accounts.ravi: login
  users.session.duration: 8h
  passwordPattern: "^.{16,64}$"
```

```yaml
# not-validated: fragment of argocd-rbac-cm data, shown on its own
policy.csv: |
  p, ci-bot, applications, get, team-asha/*, allow
  p, ci-bot, applications, sync, team-asha/guestbook-staging, allow
  g, ravi, role:admin
```

```bash
# Ravi, while admin is still enabled: set his own password, then disable admin as above
argocd account update-password --account ravi --current-password "$ADMIN_PW" --new-password "$RAVI_PW"

# Issue a 30-day token for ci-bot (needs accounts/update on ci-bot, which role:admin has)
argocd account generate-token --account ci-bot --expires-in 720h --id ci-2026-12
argocd account get --account ci-bot          # shows ID ci-2026-12, issued-at, expires-at

# Project token for Asha's pipeline, role ci from the team-asha AppProject
argocd proj role create-token team-asha ci --expires-in 720h --token-only
argocd proj role list-tokens team-asha ci    # shows the issued-at needed for delete-token

# The pipeline uses either token as a bearer token
export ARGOCD_AUTH_TOKEN="<token>"
argocd app sync guestbook-staging --server argocd.example.com
```

After `create-token`, the AppProject carries the token metadata (the token string itself is never stored):

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-asha
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/team-asha/*
  destinations:
    - name: staging
      namespace: team-asha-*
  roles:
    - name: ci
      policies:
        - p, proj:team-asha:ci, applications, sync, team-asha/guestbook-staging, allow
      jwtTokens:
        - iat: 1795996800
          exp: 1798588800
          id: 6f1c2a9e-3b7d-4f0e-9a51-2c8d7e4b1f03
status:
  jwtTokensByRole:
    ci:
      items:
        - iat: 1795996800
          exp: 1798588800
          id: 6f1c2a9e-3b7d-4f0e-9a51-2c8d7e4b1f03
```

The `ci-bot` token's subject is `ci-bot`, so the two direct `p` lines apply; it has no `g` binding, which avoids the SSO name-collision problem described in [[02 - The RBAC Model and Policy Language]]. `ravi` has only `login`, so nobody can issue API tokens for him, and his password change revokes his old sessions.

> [!info] Built from
> Keys and capabilities from `util/settings/accounts.go` and `docs/operator-manual/user-management/index.md`; CLI flags from `cmd/argocd/commands/account.go` and `project_role.go`; token metadata layout from `AppProjectStatus` and `JWTToken` in `pkg/apis/application/v1alpha1` and the AppProject CRD, all at v3.6.3. Timestamps and IDs are illustrative.

## Under the hood

`argocd account generate-token --account ci-bot --expires-in 720h`, then a pipeline request with that token, in the order the code runs at v3.6.3:

1. CLI: `NewAccountGenerateTokenCommand` parses the duration and calls `AccountService.CreateToken` with `Name`, `ExpiresIn` (seconds) and `Id`.
2. Server: the request passes `Authenticate` with Ravi's session ([[03 - The API Server]]). `server/account/account.go`, `CreateToken` → `ensureHasAccountPermission(ctx, "update", "ci-bot")`: Ravi is not `ci-bot`, so `enf.EnforceErr(claims, accounts, update, ci-bot)`; `role:admin` allows.
3. `settingsMgr.UpdateAccount("ci-bot", ...)` (retried on conflict): `GetAccount`, duplicate-ID check, `HasCapability(apiKey)`, `sessionMgr.Create("ci-bot:apiKey", 2592000, "ci-2026-12")` → `signClaims` (HS256 with `ServerSignature`), append the token record, `saveAccount` writes `accounts.ci-bot.tokens` to `argocd-secret` (`updateSecret` then `updateConfigMap`).
4. The token string returns to the CLI once.
5. Later, the pipeline calls `ApplicationService/Sync` with `Authorization: Bearer <token>`. `getToken` finds it, `VerifyToken` reads `iss: argocd` from the unverified token and calls `Parse`.
6. `Parse`: `jwt.ParseWithClaims` with the HMAC key check; `IssuedAtTime`; subject `ci-bot:apiKey` is not a project subject; `GetSubjectAccountAndCapability` → `ci-bot`, `apiKey`; `claims["sub"] = "ci-bot"`; `GetAccount`; enabled; capability; `jti` present; `storage.IsTokenRevoked`; `account.TokenIndex("ci-2026-12") != -1`; `iat` after `PasswordMtime`. No renewal for `apiKey` tokens.
7. RBAC sees subject `ci-bot` and matches `p, ci-bot, applications, sync, team-asha/guestbook-staging, allow`.

For a local login instead: `server/session/session.go`, `create` → rate limiter → `VerifyUsernamePassword` → `Create("<user>:login", UserSessionDuration, uuid)`; the gateway sets the cookie. For a project token: `server/project/project.go`, `createToken` → `validateProject` → project lock → `GetRoleByName` → `projects, update` or `IsMember` → `ValidateJWTTokenID` → `sessionMgr.Create("proj:<p>:<r>", expiresIn, id)` → `NormalizeJWTTokens` → `AppProjects.Update` → `logEvent`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| "account ci-bot does not have token with id ..." | The token was deleted from `accounts.ci-bot.tokens` (by `delete-token` or by a GitOps tool overwriting `argocd-secret`) | Issue a new token; exclude account keys from GitOps management |
| "token is revoked, please re-login" | The token's `jti` is in the Redis revocation list after logout | Log in again |
| "account password has changed since token issued" | Password changed after the token was issued; applies to API tokens too | Issue a new token after password changes |
| "account ci-bot is disabled" / "does not have 'apiKey' capability" | `accounts.ci-bot.enabled: "false"`, or capability removed | Intended if done on purpose; otherwise restore the key |
| Every local login and local token fails at once | An unparsable `accounts.<name>.enabled` or `accounts.<name>.passwordMtime` | Fix the value (boolean; RFC 3339) |
| Old admin sessions still work after a password reset | `admin.passwordMtime` written in a non-RFC 3339 format and ignored | Write it with `date -u +%FT%TZ`, or restart the API server |
| `generate-token --account admin` fails | `admin` has only `login`, by design | Use a dedicated account with `apiKey` |
| "Invalid username or password" for the right password | Failure limit reached for that user on that API server replica | Wait for the window (default 300 s) or restart the replica; investigate the failures |
| Everyone logged out, all tokens invalid | `server.secretkey` changed (`argocd-secret` recreated or rotated) | Restore the Secret, or reissue all tokens |
| Project token "JWT token for role 'ci' issued at ... does not exist in project" | Token deleted from the project, or project recreated | Issue a new token |
| `proj role delete-token` reports success but the token still works | Wrong issued-at value; the server ignores unknown tokens | Check `list-tokens` and use the exact `iat` |
| A pipeline token kept working after "expiring" | A holder minted a new token through self-access | Rotate by password change or by removing `apiKey`; review the token list |

## Debugging

- **Who am I?** `argocd account get-user-info` shows `loggedIn`, the username, issuer and groups as the server sees them.
- **What tokens exist?** `argocd account get --account <name>` lists API token IDs and times; `argocd account list` lists accounts with enablement and capabilities. `argocd proj role list-tokens <project> <role>` (add `-u` for Unix times) and `argocd proj role get <project> <role>` show project tokens.
- **What does my local token contain?** `argocd account session-token -o json` prints the current context's token with issuer and username; decode the JWT payload locally to see `sub`, `iat`, `exp` and `jti`.
- **Can this token do X?** `argocd account can-i sync applications team-asha/guestbook-staging --auth-token "$TOKEN"`.
- **Server logs.** "Login successful" and "Login failed" with `login.type: local` and the username (`server/session/session.go`); "User <name> failed login N time(s)"; "User <name> had too many failed logins (N)"; "Session cache size exceeds N entries, removing random entry"; "user '<a>' updated password of user '<b>'"; "failed to invalidate token" when the Redis revocation write fails at logout.
- **Metrics.** `argocd_login_request_total{status="success|failure"}` on the API server metrics port ([[05 - Argo CD Metrics Reference]]).
- **Raw state.** `kubectl get cm argocd-cm -n argocd -o yaml` for `accounts.*` and `admin.enabled`; `kubectl get secret argocd-secret -n argocd -o jsonpath='{.data.accounts\.ci-bot\.tokens}' | base64 -d` for the token list.

## When to use which credential

| Caller | Use | Why |
|---|---|---|
| People in an organisation with an identity provider | SSO ([[04 - SSO in Argo CD]]) | Central lifecycle, groups, MFA; no Argo CD passwords |
| A few people, no identity provider | Local accounts with `login` only | Simple; set a long `passwordPattern` and short `users.session.duration` |
| Break-glass access when SSO is down | One local account with `login`, kept disabled until needed, or `admin` re-enabled through `kubectl` | Works without the identity provider; disabling blocks its sessions immediately |
| CI acting on one project | Project role token with expiry | Scoped by the role, revocable per token, no account to manage |
| Automation across projects | Local account with only `apiKey`, direct `p` lines, tokens with expiry | No password to steal; revoke everything at once by removing `apiKey` |
| Day-to-day administration | Not `admin` | Disable `admin` once named admins exist, as the docs recommend |

## Sources

- `argo-cd` `util/settings/accounts.go`, `Account`, `AccountCapability`, `GetAccounts`, `parseAdminAccount`, `parseAccounts`, `saveAccount`, `UpdateAccount`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `InitializeSettings`, `initialPasswordLength`, `GetPasswordPattern`, `UserSessionDuration` loading, at v3.6.3
- `argo-cd` `util/session/sessionmanager.go`, `Create`, `signClaims`, `GetSubjectAccountAndCapability`, `Parse`, `VerifyUsernamePassword`, `lockUser`, `updateFailureCount`, `pickRandomNonAdminLoginFailure`, `exceededFailedLoginAttempts`, `VerifyToken`, `RevokeToken`, at v3.6.3
- `argo-cd` `util/session/state.go`, `userStateStorage`, `RevokeToken`, `loadRevokedTokens`, `watchRevokedTokens`, at v3.6.3
- `argo-cd` `server/account/account.go`, `UpdatePassword`, `CanI`, `ensureHasAccountPermission`, `CreateToken`, `DeleteToken`, at v3.6.3
- `argo-cd` `server/session/session.go`, `Create`, `create`, `Delete`; `server/logout/logout.go`, `ServeHTTP`, at v3.6.3
- `argo-cd` `server/project/project.go`, `createToken`, `deleteToken`, `GetDetailedProject`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go`, `AppProjectStatus`, `GetJWTToken`, `RemoveJWTToken`, `NormalizeJWTTokens`; `types.go`, `JWTToken`, at v3.6.3
- `argo-cd` `util/password/password.go`, `HashPassword`; `common/common.go`, `PasswordPatten`, `ChangePasswordSSOTokenMaxAge`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/account.go`, `bcrypt.go`, `project_role.go`, `logout.go`, `admin/initial_password.go`, at v3.6.3
- `argo-cd` `docs/operator-manual/user-management/index.md`, `docs/getting_started.md`, `docs/faq.md`, `docs/user-guide/projects.md`, at v3.6.3
- GitHub security advisories (read 2026-11-30): GHSA-86m4-q4hw-93p2 (CVE-2021-26922), GHSA-9h6w-j7w4-jr52 (CVE-2021-26921), GHSA-4439-h7jw-5cjj (CVE-2025-61560), GHSA-2vgg-9h6w-m454 (CVE-2024-21662), GHSA-786q-9hcg-v9ff (CVE-2025-55190), from https://github.com/argoproj/argo-cd/security/advisories

## Key takeaways

- Local accounts are keys in `argocd-cm` (capabilities, enabled) and `argocd-secret` (bcrypt hash, password time, token list); `admin` is special and can only log in.
- `login` yields sessions from a password; `apiKey` lets tokens be issued. Machine accounts should have only `apiKey`.
- All Argo CD tokens are HS256 JWTs signed with `server.secretkey`; every request re-checks the account's existence, enablement, capability, token list, revocation list and password time, so revocation is immediate.
- Sessions renew while active and are revoked on logout through Redis; API tokens and project tokens are revoked by deleting their record; a password change revokes all of an account's tokens.
- An account can always mint tokens for itself, so token expiry is not containment; revoke by password change, disabling, or removing `apiKey`.
- Login throttling is per username and per API server process, in memory, and does not cover SSO.

## Common misconceptions

- **"Changing a password only logs out sessions."** It also invalidates every API token issued before the change.
- **"A token with `--expires-in 1h` limits the damage of a leak to one hour."** The holder can issue itself a non-expiring token.
- **"Only project admins can create project tokens."** Members of the role's `groups` can, too.
- **"Deleting `argocd-initial-admin-secret` locks me out."** It only holds the first generated password; the hash is in `argocd-secret`.
- **"Logout revokes every kind of token."** It revokes the cookie's token if it has an expiry; API and project tokens are revoked by deletion.
- **"Failed-login limits are shared across replicas."** Each API server process counts on its own.

## Self-check questions

1. Which keys make `ci-bot` an account that can have API tokens but cannot log in, and where does its token list live?
2. List every check `Parse` performs for an account API token, in order.
3. Why can `admin` never use an API token?
4. What revokes a single project token, and what revokes all of them at once?
5. A pipeline token was created with `--expires-in 24h` and leaked a week ago. Can it still matter? What do you check and what do you do?
6. Why does an idle UI session expire after `users.session.duration` while an active one does not?
7. Ravi resets the admin password following the FAQ, with `admin.passwordMtime` set from `date +%FT%T%Z`. What happens to sessions issued before the reset?

> [!success]- Answers
> 1. `accounts.ci-bot: apiKey` in `argocd-cm` (no `login`); the token list is `accounts.ci-bot.tokens` in `argocd-secret`.
> 2. HMAC signature with `server.secretkey` (HMAC algorithms only) and time claims; issued-at present; subject not `proj:...`; capability from the suffix (`apiKey` by default); account exists; enabled; has `apiKey`; `jti` present; not revoked; `jti` in the account's token list; issued after `passwordMtime`.
> 3. `parseAdminAccount` hard-codes its capabilities to `login`, so `CreateToken` refuses and `Parse` would reject an `admin:apiKey` token.
> 4. `argocd proj role delete-token` (by issued-at) removes one entry from `status.jwtTokensByRole`; deleting the project or rotating `server.secretkey` invalidates all of them.
> 5. Yes: while it was valid, the holder could have minted more tokens for the same account through self-access. Check `argocd account get --account <name>` for unknown token IDs, then revoke everything by changing the account's password, disabling it, or removing `apiKey`, and issue a fresh token.
> 6. `Parse` reissues a `login` token with the same lifetime when less than 5 minutes remain, and the server returns it as a new cookie; this only happens when a request arrives in that window.
> 7. `%Z` prints a zone name such as `UTC`, which is not RFC 3339, so `parseAdminAccount` ignores the value and `PasswordMtime` stays empty: old sessions remain valid until they expire or until an API server restart sets a fresh mtime in `InitializeSettings`.

## Exercises

1. Read `parseAccounts` and list every malformed value that breaks all accounts versus one that is ignored. Write a CI check for your `argocd-cm`.
2. Design the credential setup for a company with SSO, three CI systems and a break-glass procedure. For each credential, state the issuer, lifetime, storage, RBAC subject and revocation method.
3. Read `ensureHasAccountPermission`, `CreateToken` and `UpdatePassword` and write down exactly what a stolen `apiKey` token for `ci-bot` can do to the `ci-bot` account itself.
4. Draw the logout path from the UI to every API server replica, including the Redis key, the pub/sub message and the 15-second resync, and say what happens if Redis is down during logout.
5. Write a runbook for "a project token leaked": how to find it, revoke it, confirm it is dead, and reduce the impact of the next leak.

## What changed in your mental model?

Before: local accounts are a fallback login, and tokens are long-lived secrets that work until they expire. After: accounts are a few keys in `argocd-cm` and `argocd-secret`, and every Argo CD token is re-validated on every request against that live state, so disabling, capability removal, deletion and password changes revoke at once. Expiry is weaker than it looks because an account can always issue tokens for itself; the strong controls are the account's capability, its enablement and its password time.

## Can you explain this to a teammate?

A teammate's pipeline fails with "account ci-bot does not have token with id ci-2026-12" right after someone redeployed Argo CD's configuration from Git. Explain in two minutes where Argo CD records issued tokens, why the redeploy broke them, and how to prevent it.

## Red-team this design

> Ravi keeps `admin` enabled with the generated password for emergencies and leaves `argocd-initial-admin-secret` in place. CI uses a local account `deploy` with `apiKey, login`, bound with `g, deploy, role:admin`, and a token without expiry stored as a CI variable visible to every repository. Asha's team's project role `ci` lists the SSO group `example-org:engineering` "so engineers can debug the pipeline". `argocd-secret` is managed by a GitOps tool from a sealed template.

What can go wrong?

> [!success]- Discussion
> - **`admin` enabled with the initial password in a Secret:** anyone who can read Secrets in the `argocd` namespace has admin. Change the password, delete the initial Secret, then disable `admin` and keep a separate break-glass procedure.
> - **`deploy` with `login`:** it has a password that can be guessed or phished, protected only by per-replica, in-memory throttling. Give machine accounts only `apiKey`.
> - **`g, deploy, role:admin`:** an SSO group named `deploy` inherits admin; and admin for CI is far more than syncing. Use direct, narrow `p` lines.
> - **Non-expiring token visible to every repository:** any repository's pipeline can use it, and through self-access mint more tokens. Use project tokens per team with expiry, or at least limit visibility, and rotate by password change or removing `apiKey`.
> - **The whole engineering group in the role's `groups`:** every engineer can call `create-token` for `proj:team-asha:ci` and keep a token after leaving the team, because the token does not depend on group membership after issuance.
> - **GitOps-managed `argocd-secret`:** each sync overwrites the API server's own writes (`accounts.*.tokens`, password hashes, `server.secretkey` if templated), breaking or resurrecting tokens. Manage only the keys you own, or exclude this Secret.

## Common interview and system-design question

*"How would you design machine credentials for a deployment platform's API?"* A strong answer distinguishes human sessions (short, renewed while active, revocable at logout) from machine tokens (scoped to the narrowest unit, here a project role, with expiry and a server-side record so they can be revoked individually), explains why stateless signed tokens still need server-side checks on every request (account enabled, capability, token record, revocation list, issued-after-password-change) to make revocation immediate, and covers signing-key rotation as the global kill switch. It discusses self-service issuance as a trade-off (convenient, but a stolen token can renew itself), throttling of password logins and its per-process limits, and keeping credential state out of GitOps overwrites. Strong candidates point to real history, such as tokens that once survived logout or account disabling.

## What to build next

Replace any CI use of human or `admin` credentials with project role tokens or an `apiKey`-only account, each with expiry, and write the revocation runbook from exercise 5. Then read [[04 - SSO in Argo CD]] to move the people off local accounts.

**Next:** [[04 - SSO in Argo CD]]
