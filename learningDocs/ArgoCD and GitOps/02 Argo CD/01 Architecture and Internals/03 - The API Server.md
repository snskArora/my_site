#argocd #api-server #rbac #troubleshooting

# The API server

> [!abstract] What you will learn
> - Everything `argocd-server` serves at v3.6.3: the gRPC services, the REST gateway, gRPC-Web, the UI, webhooks, SSO endpoints, the terminal, extensions, health and metrics.
> - How one port (8080) carries all of it: the connection multiplexer, TLS and plain modes, and the loopback connection the REST gateway uses.
> - The exact order of the gRPC interceptor chain, and where authentication happens.
> - How a request is authenticated: where the token is read from, how Argo CD-issued and SSO-issued tokens are verified, renewal, revocation and anonymous access.
> - How authorization happens inside each service method, and how the API server hides whether an Application exists.
> - The HTTP security measures (content-type enforcement, cookie flags, framing headers) and the settings that change them.
> - How to debug "permission denied", login loops, gateway errors and restarts.

## The problem

The API server is the only Argo CD component meant to be reachable by people and external systems. It holds the keys: it can read every repository and cluster credential Secret in its namespace, patch and delete any object in managed clusters, and create sessions. It is also the component people misconfigure most often: TLS terminated twice or not at all, gRPC broken by an ingress, "permission denied" with no obvious reason, or a login that loops. To run it safely and debug it quickly you need to know its request path end to end. [[01 - Argo CD Architecture Overview]] placed it in the system and [[02 - The Application Resource End to End]] showed that it acts mostly by writing Application fields; this chapter opens it up.

## What it serves

All on the main port (default 8080, `common.DefaultPortAPIServer`) unless noted. The routes are registered in `server/server.go`, `newHTTPServer`, `registerDexHandlers` and `newGRPCServer`.

| Path or protocol | What | Authentication |
|---|---|---|
| gRPC (HTTP/2, `content-type: application/grpc`) | The 14 gRPC services below, plus gRPC reflection | gRPC interceptor (`Authenticate`) |
| gRPC-Web (`content-type: application/grpc-web+proto`) | The same services for clients behind HTTP/1.1 proxies (`argocd --grpc-web`) | Same interceptor |
| `/api/v1/...`, `/api/version` | REST and JSON, generated from the services' `google.api.http` annotations by grpc-gateway | Same interceptor, reached through a loopback gRPC call |
| `/api/webhook` | Git, Helm and OCI registry webhooks | None by session; provider secrets in `argocd-secret` if configured |
| `/api/badge` | Status badge images | None; off unless `statusbadge.enabled: "true"` in `argocd-cm` |
| `/auth/login`, `/auth/callback` | SSO login start and OAuth 2.0 callback | Registered only when SSO is configured |
| `/auth/logout` | Logout, revokes the token and redirects to the provider's logout URL if set | Reads the cookie |
| `/api/dex/` | Reverse proxy to Dex | Registered only when SSO is configured |
| `/terminal` | Web terminal over WebSocket | HTTP auth middleware plus RBAC `exec, create`. Off unless `exec.enabled: "true"` |
| `/extensions/` | Proxy extensions to backend services. **Beta** | HTTP auth middleware plus RBAC `extensions, invoke`. Off unless `server.enable.proxy.extension: "true"` |
| `/extensions.js` | Concatenated UI extension scripts from `/tmp/extensions/` | None |
| `/swagger-ui`, `/swagger.json` | API documentation | None; disable with `server.disable.swagger.ui` |
| `/healthz` (and `/healthz?full=true`) | Liveness and readiness | None |
| `/download/argocd-linux`, `/download/argocd-linux-<arch>` | The CLI binary from the server's own image | None |
| `/` | The UI's static files, embedded in the binary, with an optional overlay from `--staticassets` (`/shared/app`) | None (the UI then calls the API) |
| Port 8083: `/metrics`, `/debug/pprof/` | Prometheus metrics, profiler (only when `server.profile.enabled`) | None |

### The gRPC services

Registered in `newGRPCServer`, each defined by a `.proto` file under `server/`:

| Service | Proto package | Purpose | Overrides authentication? |
|---|---|---|---|
| `grpc.health.v1.Health` | standard | gRPC health checks | Yes, always allowed (`healthServer.AuthFuncOverride`) |
| `VersionService` | `version` | Version info | Yes; returns only the version string to callers who are not logged in |
| `SessionService` | `session` | Login (`Create`), logout, `GetUserInfo` | Yes; authenticates if it can, never fails |
| `SettingsService` | `cluster` (sic) | Settings for the UI, plugins | Yes for `/cluster.SettingsService/Get` (the login page needs it); other methods require a valid token |
| `ApplicationService` | `application` | Applications, sync, resources, logs, actions | No |
| `ApplicationSetService` | `applicationset` | ApplicationSets | No |
| `ProjectService` | `project` | AppProjects, project tokens | No |
| `ClusterService` | `cluster` | Cluster credentials | No |
| `RepositoryService` | `repository` | Repositories and write repositories | No |
| `RepoCredsService` | `repocreds` | Credential templates | No |
| `AccountService` | `account` | Local accounts, `can-i`, API tokens | No |
| `CertificateService` | `certificate` | TLS and SSH known-hosts entries for repositories | No |
| `GPGKeyService` | `gpgkey` | GnuPG public keys | No |
| `NotificationService` | `notification` | Lists notification triggers, services and templates | No |

Note the `SettingsService` quirk: `server/settings/settings.proto` declares `package cluster`, so its full method names start with `/cluster.SettingsService/`. When `Get` is called without a session it returns a reduced set; banner content, resource overrides and the controller namespace are only included for logged-in users (`server/settings/settings.go`, `Get`).

## One port, four protocols

```mermaid
flowchart TB
    L["TCP listener :8080"] --> M{"cmux"}
    M -->|"HTTP/1.x request line"| P["Plain HTTP server"]
    M -->|"anything else, TLS mode"| T["TLS listener, ALPN http/1.1 then h2"]
    M -->|"HTTP/2 with content-type application/grpc, plain mode"| G["gRPC server"]
    T --> M2{"cmux inside TLS"}
    M2 -->|"HTTP/1.x"| H["HTTPS server"]
    M2 -->|"HTTP/2 with content-type application/grpc"| G
    P -->|"TLS mode"| R["307 redirect to https"]
    P -->|"plain mode"| H
    H --> SW{"handlerSwitcher"}
    SW -->|"path /api/badge or /auth/logout"| BL["badge or logout handler"]
    SW -->|"content-type application/grpc-web+proto"| GW["grpc-web wrapper"] --> G
    SW -->|"everything else"| MUX["http.ServeMux: /api/, /terminal, /auth/, /api/dex/, /swagger-ui, /healthz, /"]
    MUX -->|"/api/"| GWY["grpc-gateway"] -->|"loopback gRPC to localhost:8080"| L
```

`Run` in `server/server.go` builds this with the cmux library (a connection multiplexer that peeks at the first bytes of a connection to decide which server gets it):

- **TLS mode** (the default, `useTLS()` is true when not `--insecure` and a certificate exists). Plain HTTP/1.x requests on 8080 go to a redirect server that answers `307 Temporary Redirect` to `https://<host><path>` (`newRedirectServer`). Everything else is treated as TLS. Inside TLS a second cmux sends HTTP/1.x to the HTTPS server and HTTP/2 requests with `content-type: application/grpc` to the gRPC server. ALPN advertises `http/1.1` before `h2`, as the code comment explains, "By putting http/1.1 first, we ensure that HTTPS clients will use http/1.1, which is the only protocol our server supports for HTTPS clients. By including h2 in the list, we ensure that gRPC clients know we support http2". The certificate is read on every handshake through `GetCertificate`, so a renewed certificate takes effect without a restart.
- **Plain mode** (`--insecure`, or `server.insecure: "true"`). HTTP/1.x goes to the HTTP server, HTTP/2 gRPC to the gRPC server. This is how you run it behind an ingress or load balancer that terminates TLS.

The gRPC server itself is created without TLS credentials ("TLS handshaking occurs in cmux handling", comment in `newGRPCServer`).

> [!warning] Ingresses and gRPC
> The CLI's default protocol is gRPC over HTTP/2. An ingress that terminates TLS and forwards HTTP/1.1 breaks it; the CLI then fails, or warns and falls back. Either route gRPC separately with an HTTP/2-capable backend protocol, or use `argocd --grpc-web`, which sends gRPC-Web over HTTP/1.1 to the same port. Ingress recipes are in `docs/operator-manual/ingress.md`.

### Where the TLS certificate comes from

`util/settings/settings.go` loads the server certificate from the `argocd-server-tls` Secret if it exists, otherwise from `tls.crt` and `tls.key` in `argocd-secret`. If neither exists and the server is not insecure, `InitializeSettings` generates a self-signed certificate for `localhost`, `argocd-server`, `argocd-server.<ns>`, `argocd-server.<ns>.svc` and `argocd-server.<ns>.svc.cluster.local`, and saves it in `argocd-secret`. TLS versions and ciphers come from `server.tls.minversion` (default `1.2`), `server.tls.maxversion` (default `1.3`) and `server.tls.ciphers` in `argocd-cmd-params-cm`. Details in `docs/operator-manual/tls.md`.

## The REST gateway

The REST API is not a separate implementation. `newHTTPServer` creates a grpc-gateway (v1.16.0) `ServeMux` and registers each service's generated handler with a gRPC client connection created in `Listen`:

```go
conn, err := grpc.NewClient(fmt.Sprintf("localhost:%d", server.ListenPort), dOpts...)
```

So a REST request travels: HTTP server, `/api/` handler chain, grpc-gateway, then a real gRPC call over loopback back into port 8080, through cmux, into the gRPC server and its interceptors. In TLS mode the loopback connection uses the server's own TLS configuration with `InsecureSkipVerify = true`, because it only ever connects to itself. The practical consequences:

- Every REST call passes the same authentication and RBAC as a native gRPC call. There is no second code path to secure.
- HTTP headers become gRPC metadata by grpc-gateway's rules (`runtime/mux.go`, `DefaultHeaderMatcher`, and `runtime/context.go`, `AnnotateContext`, at v1.16.0): `Authorization` is passed as `authorization`; other standard headers including `Cookie` become `grpcgateway-<Header>`, so the cookie arrives as `grpcgateway-cookie`; headers prefixed `Grpc-Metadata-` arrive without the prefix; and the gateway adds `x-forwarded-for` and `x-forwarded-host`.
- gRPC status codes become HTTP status codes: `Unauthenticated` is 401, `PermissionDenied` 403, `NotFound` 404, `InvalidArgument` and `FailedPrecondition` 400, `Aborted` 409 (`runtime/errors.go`, `HTTPStatusFromCode`).
- JSON uses Argo CD's own marshaler (`util/grpc/json.go`, `JSONMarshaler`, plain `encoding/json`), because the default protobuf JSON marshaler cannot handle the Kubernetes types.
- Server-streaming RPCs, such as `Watch` at `/api/v1/stream/applications`, become long-lived HTTP responses that deliver one JSON message per event; the UI consumes them with `EventSource`, and the gzip wrapper skips requests with `Accept: text/event-stream` so events are not buffered (`compressHandler`).
- Response metadata can set cookies: `translateGrpcCookieHeader` turns a `SessionResponse` token into the `argocd.token` cookie, and a `renew-token` header (set by `Authenticate`, below) into a refreshed cookie.

The `/api/` handler chain, outermost first: `withNoCacheHeaders` (sets `Cache-Control: no-cache, private, max-age=0`, `Pragma: no-cache`, `Expires` in 1970, `X-Accel-Expires: 0`), `enforceContentTypes`, the OpenTelemetry context extractor, gzip if `server.enable.gzip` (default `true`), then the gateway.

## The gRPC interceptor chain

Unary calls pass these interceptors in order (`newGRPCServer`):

1. `bug21955WorkaroundInterceptor`: unescapes repository URLs, credential URL patterns and cluster IDs that arrive URL-escaped in REST paths. It runs before authentication, and its comment notes it "must treat every request as untrusted".
2. Logging (`logging.UnaryServerInterceptor`), which logs call completion.
3. Prometheus server metrics (`grpc_server_handled_total` and friends; latency histograms only if `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true`).
4. **Authentication**: `grpc_auth.UnaryServerInterceptor(server.Authenticate)`. If the service implements `AuthFuncOverride`, that runs instead (go-grpc-middleware v2.3.4, `interceptors/auth/auth.go`).
5. User-agent check: clients identifying as `argocd-client/<version>` must satisfy `>= 1.4.0` (`common.MinClientVersion`), otherwise `FailedPrecondition` "unsatisfied client version constraint".
6. Payload logging: logs `received unary call <method>` at info level with `grpc.request.content` and the caller's claims (the `groups` claim only at debug level), except for a fixed list of sensitive methods whose bodies are never logged: cluster create and update, session create, password update, GPG key create, repository and write-repository create, update and validate, credential template create and update, `PatchResource` and `GetManifestsWithFiles`.
7. Error translation for Kubernetes errors and Git errors into proper gRPC codes.
8. Panic recovery.

Stream calls use the same chain without the first interceptor. All calls also pass an OpenTelemetry stats handler. Message size limits are 200 MiB in both directions by default (`apiclient.MaxGRPCMessageSize`, from `ARGOCD_GRPC_MAX_SIZE_MB`, default `200`), although the code comment above it still says 100MB.

> [!danger] Payload logs can contain secrets
> Only the methods in `sensitiveMethods` are excluded from payload logging. Others, such as `ApplicationService/Create` or `Update`, are logged at info level with their full body. An Application with inline Helm `values` containing a password puts that password in the API server's logs. Keep secrets out of Application specs ([[05 - Secrets in GitOps]]) and treat API server logs as sensitive.

## Authentication

### Where the token comes from

`getToken` (`server/server.go`) looks in this order and returns the first hit:

1. gRPC metadata `token`. The CLI sends this (`pkg/apiclient/apiclient.go`, `jwtCredentials`, `MetaDataTokenKey = "token"`). With `--grpc-web` it becomes an HTTP header `token`. Through the REST gateway you can send it as `Grpc-Metadata-Token`.
2. `authorization: Bearer <jwt>`, only if the value parses as a JWT (`jwtutil.IsValid`).
3. The `argocd.token` cookie, from `grpcgateway-cookie`, joined from chunks if the token was split (below).

No token means `codes.Unauthenticated` "no session information" (`ErrNoSession`).

### How the token is verified

`Authenticate` calls `getClaims`, which calls `SessionManager.VerifyToken` (`util/session/sessionmanager.go`). That function first parses the JWT *without* verifying it, only to read `iss`, then chooses the real verification:

- **`iss: argocd`** (`SessionManagerClaimsIssuer`): an Argo CD-issued token. `Parse` verifies the signature with `server.secretkey` from `argocd-secret`, accepting only HMAC algorithms (`token.Method.(*jwt.SigningMethodHMAC)`; Argo CD signs with HS256 in `signClaims`). Then:
  - A subject of the form `proj:<project>:<role>` is a project role token. It is valid only if the project still lists a token for that role with the same issued-at time and ID (`proj.GetJWTToken`). Deleting the token from the project revokes it.
  - Otherwise the subject is `<account>` or `<account>:<capability>` (`login` for UI sessions, `apiKey` for API tokens, the default when no suffix). The account must exist and be enabled and have that capability; the token must have a `jti` (JWT ID); the `jti` must not be revoked; an `apiKey` token's `jti` must still be in the account's token list; and the token must have been issued after the account's last password change (`PasswordMtime`).
  - A `login` token with less than 5 minutes left (`autoRegenerateTokenDuration`) is reissued with the same lifetime. `Authenticate` sends it as a `renew-token` response header, which the gateway turns into a new cookie. That is how an active UI session stays alive past its original 24 hours.
- **Any other issuer**: an SSO token. The API server verifies it against the OIDC provider (Dex at `/api/dex`, or the issuer in `oidc.config`) with `prov.Verify`, checks the token ID (`jti`, or Microsoft Entra ID's `uti`, or for Dex the access-token hash) against the revocation list, and returns its claims. An expired token returns a placeholder claim `iss: sso` so the UI can tell "expired" from "invalid". If OIDC is configured and refresh tokens are cached, `getClaims` tries `CheckAndRefreshToken` and, on success, uses the refreshed token. When groups are not in the token, `SetGroupsClaimFromEndpoint` can fetch them from the provider's userinfo endpoint.

If verification fails, `Authenticate` checks `users.anonymous.enabled` in `argocd-cm`. If anonymous access is on, the request continues with empty claims, and RBAC then applies only `policy.default`. Otherwise the error is returned. With `--disable-auth` (`server.disable.auth: "true"`), `Authenticate` returns immediately and the RBAC enforcer is disabled (`enf.EnableEnforce(!opts.DisableAuth)` in `NewServer`), so everyone can do everything. Never use it outside a disposable test cluster.

### Token kinds at a glance

| Token | Issued by | Subject | Lifetime | Revoked by |
|---|---|---|---|---|
| Local UI session | `SessionService.Create` after username and password | `<user>:login` | `users.session.duration`, default 24h (`settings.UserSessionDuration`), renewed within 5 minutes of expiry while active | Logout (Redis revocation list), password change |
| Account API token | `AccountService.CreateToken` | `<user>` (capability `apiKey`) | Chosen at creation; `0` means no expiry | Deleting it from the account |
| Project role token | `ProjectService.CreateToken` | `proj:<project>:<role>` | Chosen at creation | Deleting it from the project |
| SSO session | The identity provider (or Dex), via `/auth/callback` | `federated_claims.user_id` when present (Dex sets it), otherwise the provider's `sub` | The provider's ID token lifetime, refreshed if refresh tokens are available | Logout, provider-side expiry |

All four can be used as a bearer token. A `server.secretkey` rotation invalidates every Argo CD-issued token at once. See [[03 - Local Users, Accounts and API Tokens]] and [[04 - SSO in Argo CD]].

### Local login

`SessionService.Create` (`server/session/session.go`) has `AuthFuncOverride`, so it runs without a token. It takes a slot from the login rate limiter (at most `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT` concurrent logins, default 50, divided by `ARGOCD_API_SERVER_REPLICAS`), then `VerifyUsernamePassword`:

- serialises attempts per username (256 striped locks);
- rejects blank passwords and usernames over 32 bytes;
- pads every attempt with a random delay so the total time is between 0.5 and 1 second, against timing-based user enumeration;
- after 5 failures for a user within 300 seconds (`ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT`, `ARGOCD_SESSION_FAILURE_WINDOW_SECONDS`), refuses further attempts for that user with the same "Invalid username or password" message until the window passes;
- hashes a dummy password for unknown users so their response takes as long;
- requires the account to be enabled and to have the `login` capability.

On success it returns a JWT with subject `<user>:login`, a random UUID as `jti` and the session duration as expiry. Through the REST gateway the response also sets the cookie.

### SSO login

`/auth/login` (`util/oidc/oidc.go`, `HandleLogin`) checks that the `return_url` is one of the configured `url` or `additionalUrls` (`isValidRedirectURL`), creates a `state` value bound to the browser (and a PKCE verifier if `enablePKCEAuthentication` is set), and redirects to the provider. `/auth/callback` (`HandleCallback`) verifies the state, exchanges the code, verifies the returned ID token, caches the refresh token if any, and sets the raw ID token as the `argocd.token` cookie. From then on the cookie is verified on every request as described above. Changing SSO configuration restarts the API server's listeners (below).

### The session cookie

`httputil.SetTokenCookie` (`util/http/http.go`) writes `argocd.token` with `path=/<basehref>`, `SameSite=lax`, `httpOnly`, and `Secure` only when the server is not running with `--insecure`. Tokens longer than one cookie (SSO ID tokens with many groups often are) are split into chunks named `argocd.token`, `argocd.token-1`, `argocd.token-2` and so on, the first one prefixed with the chunk count, each at most 4093 bytes including attributes. More than `ARGOCD_MAX_COOKIE_NUMBER` chunks (default 20, `server.http.cookie.maxnumber`) is an error asking the administrator to raise the limit.

> [!warning] `--insecure` drops the `Secure` cookie flag
> When TLS is terminated at an ingress and the server runs with `server.insecure: "true"`, the cookie is sent without `Secure`. Make sure the ingress redirects plain HTTP to HTTPS for the Argo CD host, or a plain-HTTP request could carry the session cookie in cleartext.

## Authorization

Authentication only attaches claims to the request context (`ctx.Value("claims")`). Each service method then calls the RBAC enforcer explicitly. There is no global authorization interceptor. A typical check is:

```go
s.enf.EnforceErr(ctx.Value("claims"), rbac.ResourceApplications, rbac.ActionSync, a.RBACName(s.ns))
```

The resource object is `<project>/<name>`, or `<project>/<namespace>/<name>` for apps outside the control-plane namespace (`util/security/rbac.go`, `RBACName`). `RBACPolicyEnforcer.EnforceClaims` (`server/rbacpolicy/rbacpolicy.go`) then evaluates, with Casbin (the authorization library Argo CD uses to evaluate policy rules):

1. The default role from `policy.default`, if set.
2. For project-scoped resources, the project's own role policies are added at runtime. If the subject is a project token (`proj:...`), that project's role policies are added to, not substituted for, the rest: the built-in policy, the `argocd-rbac-cm` lines and `policy.default` still apply (`util/rbac/rbac.go` `tryGetCasbinEnforcer`, which builds its adapter from the built-in, user and runtime policies); see [[02 - The RBAC Model and Policy Language]].
3. The subject itself: `federated_claims.user_id` when the token carries it, otherwise `sub` (`util/jwt/jwt.go` `GetUserIdentifier`), for example `admin` or an SSO user ID.
4. Each group from the claims named in `scopes` in `argocd-rbac-cm` (default `["groups"]`), but only groups that appear in some grouping policy.

The first match wins. On denial, `EnforceErr` returns `PermissionDenied` with "permission denied: <resource>, <action>, <object>, sub: <subject>, iat: <time>", which the gateway maps to HTTP 403. The policy is reloaded when `argocd-rbac-cm` changes (`rbacPolicyLoader`). The language itself is in [[02 - The RBAC Model and Policy Language]].

### Not leaking existence

`getAppEnforceRBAC` (`server/application/application.go`) is written so that response codes and timing do not reveal whether an Application exists:

- Without a project in the request, both "no access" and "does not exist" return `permission denied`.
- With a project, a denied initial check still performs the lookup "to ensure that the timing of a 'no access' response is the same", and an app that exists in a different project, or that the user cannot access, returns `NotFound` exactly as a missing app would.
- After fetching, it always re-checks RBAC against the app's real project, not the one the caller claimed.

`List` filters silently: it returns only the apps the caller may `get`.

### Two RBAC checks you might not expect

- `Sync` checks `applications, get`, then sync windows, then `applications, sync`, and additionally `applications, override` for local manifests, and for syncing to a revision other than `targetRevision` when `application.sync.requireOverridePrivilegeForRevisionSync` is enabled.
- Changing an app's project requires `create` in the new project and `update` in the old one (`validateAndNormalizeApp`).

## HTTP security measures

| Measure | Default | Setting | Where |
|---|---|---|---|
| Non-GET API requests must have an allowed `Content-Type`, otherwise 415 "Invalid content type". This blocks cross-site form posts (CSRF) because browsers cannot send `application/json` cross-origin without a CORS preflight | `application/json` | `server.api.content.types` (semicolon-separated; empty disables it and logs a high-severity warning that this "may make your API vulnerable to CSRF attacks") | `enforceContentTypes` |
| `X-Frame-Options` on UI responses | `sameorigin` | `server.x.frame.options` | `newStaticAssetsHandler` |
| `Content-Security-Policy` on UI responses | `frame-ancestors 'self';` | `server.content.security.policy` | `newStaticAssetsHandler` |
| `X-XSS-Protection: 1`, `X-Robots-Tag: noindex, nofollow` on UI responses | Always | none | `newStaticAssetsHandler` |
| No-cache headers on `/api/` | Always | none | `withNoCacheHeaders` |
| Webhook body size limit | 50 MB | `webhook.maxPayloadSizeMB` in `argocd-cm` | `util/webhook/webhook.go`, `Handler` (`http.MaxBytesReader`) |
| Webhook concurrency | 50 requests, 20 refresh workers | `server.webhook.parallelism.limit`, `server.webhook.refresh.workers` | `cmd/argocd-server/commands/argocd_server.go` |
| Allow sync with `Replace=true` | Allowed | `server.sync.replace.allowed` | `Sync` |
| Login concurrency | 50 per installation, split across replicas | `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT`, `ARGOCD_API_SERVER_REPLICAS` | `server.go`, `init` |

The webhook endpoint is unauthenticated by design. The webhook docs state that the shared secret is optional "since Argo CD will still refresh applications" and recommend a secret to prevent DDoS when the server is publicly reachable (`docs/operator-manual/webhook.md`). A forged webhook can at worst trigger refreshes of apps matching the repository URL, not syncs to arbitrary content; see [[12 - Reconciliation Timing and Webhooks]].

## Startup, hot reload and self-restart

1. `NewServer`: settings bootstrap (`InitializeSettings`: admin password and `argocd-initial-admin-secret`, `server.secretkey`, self-signed certificate if needed), the `default` AppProject if missing, informers for projects, applications, ApplicationSets (cluster-wide with a namespace filter when `application.namespaces` is set), cluster secrets, and the notifications ConfigMap and Secret, the session manager, the RBAC enforcer with the built-in policy, the static assets, and the extension manager.
2. `Init` starts the informers. `Listen` opens the listeners and the gateway's loopback connection.
3. `Run` creates the OIDC client, the services, the gRPC and HTTP servers, starts serving, and waits for the project, application and cluster informers to sync ("Timed out waiting for project cache to sync" is fatal). Only then does `/healthz` return `ok`; before that, or during shutdown, it returns 503 with "API Server is not available" or "API Server is terminating".
4. `watchSettings` subscribes to settings changes. A change to the generated Dex configuration, `dex.auth.connectorId` (the Dex connector to send users to directly), `oidc.config`, `url`, `additionalUrls`, or any webhook secret makes it log `<thing> modified. restarting` and send itself a `GracefulRestartSignal`. `Run` then shuts down its servers (with a 20-second timeout) and the loop in `cmd/argocd-server/commands/argocd_server.go` listens and runs again inside the same process. A changed TLS certificate does not need a restart. A changed extension configuration updates the proxy registry in place.
5. On `SIGTERM` the same shutdown runs, but the process exits.

> [!warning] `server.metrics.listen.address` does not do what it says
> In `cmd/argocd-server/commands/argocd_server.go` the metrics address flag is declared as `command.Flags().StringVar(&metricsHost, env.StringFromEnv("ARGOCD_SERVER_METRICS_LISTEN_ADDRESS", "metrics-address"), ...)`: the environment variable is used as the flag's *name*, not its default. And `Listen` opens the metrics listener with `startListener(server.ListenHost, server.MetricsPort)`, using the main listen address. At v3.6.3 the metrics port therefore always binds to `server.listen.address`, whatever `server.metrics.listen.address` says. If you need metrics on a different interface, control access with a NetworkPolicy instead.

## Example

An illustrative Python client that logs in with a local account, reads an Application, requests a normal refresh, and starts a sync through the REST API, the same calls the UI makes. It uses only the standard library.

```python
import json
import ssl
import urllib.request

ARGOCD = "https://argocd.example.com"
CTX = ssl.create_default_context()  # the server must present a certificate this machine trusts


def call(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(ARGOCD + path, data=data, method=method)
    # Non-GET requests must use an allowed Content-Type (default application/json), or the server answers 415
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, context=CTX) as resp:
        return json.loads(resp.read() or b"{}")


# SessionService.Create: POST /api/v1/session, no token needed (AuthFuncOverride)
token = call("POST", "/api/v1/session", body={"username": "ci-bot", "password": "..."})["token"]

# ApplicationService.Get with a refresh: GET /api/v1/applications/{name}?refresh=normal
# The server sets the refresh annotation and waits until the controller has processed it
app = call("GET", "/api/v1/applications/guestbook-staging?refresh=normal", token)
print(app["status"]["sync"]["status"], app["status"]["health"]["status"])

# ApplicationService.Sync: POST /api/v1/applications/{name}/sync
# Needs RBAC applications/sync on team-asha/guestbook-staging; writes operation.sync on the Application
synced = call("POST", "/api/v1/applications/guestbook-staging/sync", token,
              body={"prune": False, "dryRun": False})
print(synced["operation"]["initiatedBy"]["username"])
```

For automation, prefer an account API token (`argocd account generate-token --account ci-bot`, which calls `AccountService.CreateToken`) or a project role token over a password login: it needs only the `apiKey` capability and can be revoked on its own.

> [!info] Built from
> Routes and JSON field names from `server/session/session.proto`, `server/application/application.proto` and the generated `pkg/apiclient/session/session.pb.go` and `pkg/apiclient/application/application.pb.go` at v3.6.3; header handling from `server/server.go`, `getToken` and `enforceContentTypes`. The account `ci-bot` is illustrative and would need `accounts.ci-bot: apiKey, login` in `argocd-cm`.

## Under the hood

A REST `POST /api/v1/applications/guestbook-staging/sync` with a bearer token, in the order the code runs (all at v3.6.3):

1. `server/server.go`, `Run`: cmux matches HTTP/1.x inside TLS (`httpsL`), served by the HTTPS `http.Server`.
2. `bug21955Workaround.ServeHTTP` (restores escaped paths for a few routes), then `withRootPath` if `--rootpath` is set, then `handlerSwitcher.ServeHTTP`: not `/api/badge` or `/auth/logout`, not gRPC-Web, so the `ServeMux`.
3. `/api/` chain: `withNoCacheHeaders`, `enforceContentTypes` (`application/json` passes), tracing context, `compressHandler`, grpc-gateway's generated `RegisterApplicationServiceHandler` route for `post: "/api/v1/applications/{name}/sync"` with `body: "*"`.
4. grpc-gateway builds metadata (`authorization`, `grpcgateway-*`, `x-forwarded-*`) and calls `ApplicationService/Sync` over the loopback connection from `Listen`.
5. cmux matches HTTP/2 `application/grpc` inside TLS; the gRPC server runs the unary chain: `bug21955WorkaroundInterceptor`, logging, metrics, `Authenticate` → `getClaims` → `getToken` → `SessionManager.VerifyToken` → `Parse` (for `iss: argocd`), user agent, payload logging, error translation, recovery.
6. `server/application/application.go`, `Sync`: `getApplicationEnforceRBACClient(get)`, sync windows, `EnforceErr(applications, sync)`, override checks, `resolveSourceRevisions`, then `argo.SetAppOperation` updates the Application, and `logAppEvent` records "initiated sync to <revision>".
7. The response goes back through the gateway's forward-response option `translateGrpcCookieHeader` (adds a refreshed cookie if `Authenticate` sent `renew-token`) and is marshalled by `JSONMarshaler`.

The controller takes over from the Application update, as described in [[02 - The Application Resource End to End]].

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| CLI: "rpc error: code = Unavailable" or a hang, UI works | gRPC over HTTP/2 not passed through the ingress | Use `--grpc-web`, or a separate gRPC ingress or backend protocol |
| Browser redirect loop or "too many redirects" | TLS terminated at the ingress, server not `--insecure`, ingress talks HTTP to 8080, gets 307 to HTTPS, repeat | Set `server.insecure: "true"`, or have the ingress speak HTTPS to the backend |
| `415 Invalid content type` from scripts | Non-GET request without `Content-Type: application/json` | Send the header; do not disable enforcement |
| `permission denied: applications, sync, team-asha/guestbook-staging, sub: ..., iat: ...` | RBAC denies; often groups missing from the token or `scopes` pointing at the wrong claim | `argocd account can-i sync applications team-asha/guestbook-staging`; check claims with `argocd account get-user-info`; check `scopes` |
| `permission denied` for an app you know exists, without a project in the request | Existence hiding: denied and missing look the same | Check RBAC on the app's real project |
| SSO login succeeds at the provider, then the UI is still logged out | Cookie too large and rejected, `url` mismatch, or `return_url` not in `url`/`additionalUrls` | Check API server logs; raise `server.http.cookie.maxnumber`; fix `url` |
| Everyone logged out and API tokens invalid | `server.secretkey` changed (`argocd-secret` recreated) | Restore `argocd-secret`; reissue tokens |
| "account ... does not have token with id ..." | API token deleted from the account | Generate a new token |
| "token is revoked, please re-login" | Token ID in the Redis revocation list after logout | Log in again |
| Short outage of the UI after editing `argocd-cm` | `watchSettings` restarted the listeners for a URL, OIDC, Dex or webhook-secret change | Expected; apply such changes in quiet periods |
| `FailedPrecondition: unsatisfied client version constraint` | Very old CLI | Upgrade the CLI |
| Metrics port reachable on all interfaces despite `server.metrics.listen.address` | The flag-name bug described above | Restrict with a NetworkPolicy |

## Debugging

- **Who am I to the server?** `argocd account get-user-info` calls `SessionService/GetUserInfo` and prints `loggedIn`, `username`, `iss` and the groups the server extracted with the configured scopes.
- **Can I do X?** `argocd account can-i <action> <resource> <object>` calls `AccountService/CanI`, the same enforcer the services use.
- **RBAC decisions in logs.** Setting `ARGOCD_RBAC_DEBUG=1` on the API server enables the enforcer's logging (`enf.EnableLog(os.Getenv(common.EnvVarRBACDebug) == "1")` in `NewServer`). Denied application access is logged at warning level with `user tried to <action> application which they do not have access to`.
- **What was called with what.** With the default info level, every non-sensitive call is logged as `received unary call <method>` or `received streaming call <method>` with `grpc.request.content` and `grpc.request.claims`.
- **Startup line.** `argocd <version> serving on port 8080 (url: <url>, tls: <bool>, namespace: <ns>, sso: <bool>)`. If `tls: false` and you expected TLS, the server is in insecure mode or has no certificate.
- **Restarts.** Look for `dex config modified. restarting`, `oidc config modified. restarting`, `url modified. restarting`, `github secret modified. restarting` and similar, followed by `API Server received signal: GracefulRestartSignal`.
- **Health.** `curl -k https://<server>:8080/healthz` returns `ok`; `?full=true` also lists clusters through a fresh database client to detect a corrupted informer (`healthCheck`).
- **Metrics.** On port 8083: `argocd_login_request_total{status}`, `argocd_redis_request_total`, `argocd_redis_request_duration`, `argocd_proxy_extension_request_total`, `argocd_proxy_extension_request_duration_seconds`, `argocd_info{version}`, and the standard `grpc_server_*` metrics (`server/metrics/metrics.go`). See [[05 - Argo CD Metrics Reference]].
- **Explore the API.** gRPC reflection is registered, so `grpcurl` can list services once you pass a token (reflection goes through the same authentication interceptor). `/swagger-ui` documents the REST routes.

## When to use which access method

| Client | Use | Why |
|---|---|---|
| Humans in a browser | UI with SSO | Cookie session, group-based RBAC, provider MFA |
| Humans on a terminal | `argocd login --sso`, then the CLI (gRPC, or `--grpc-web` behind HTTP/1.1 proxies) | Same identity as the UI |
| CI pipelines acting on one project | Project role token | Gets its project role's policies plus `policy.default` and any global line naming it; revocable per token |
| Cross-project automation | Local account with only `apiKey` capability and an API token | No interactive login; narrow RBAC |
| Kubernetes-native GitOps of Applications | `kubectl` or a parent app, not the API | No API server involved; protect with Kubernetes RBAC |
| Anything quick and dirty | Not `--disable-auth` or broad anonymous access | Both remove authentication or authorization |

## Sources

- `argo-cd` `server/server.go`, `NewServer`, `initializeDefaultProject`, `Listen`, `Init`, `Run`, `watchSettings`, `rbacPolicyLoader`, `useTLS`, `healthServer`, `newGRPCServer`, `newArgoCDServiceSet`, `translateGrpcCookieHeader`, `newHTTPServer`, `withNoCacheHeaders`, `enforceContentTypes`, `registerDexHandlers`, `newRedirectServer`, `registerDownloadHandlers`, `newStaticAssetsHandler`, `Authenticate`, `getClaims`, `getToken`, `handlerSwitcher`, `bug21955WorkaroundInterceptor`, `healthCheck`, at v3.6.3
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go`, `NewCommand`, at v3.6.3
- `argo-cd` `server/*/*.proto` (service and HTTP route definitions), at v3.6.3
- `argo-cd` `server/session/session.go`, `Create`, `AuthFuncOverride`; `server/settings/settings.go`, `Get`, `AuthFuncOverride`; `server/version/version.go`, `Version`, `AuthFuncOverride`, at v3.6.3
- `argo-cd` `server/application/application.go`, `getAppEnforceRBAC`, `List`, `Create`, `Sync`, `resolveSourceRevisions`, `validateAndNormalizeApp`, at v3.6.3
- `argo-cd` `server/application/terminal.go` and `server/extension/extension.go` (RBAC checks), at v3.6.3
- `argo-cd` `server/rbacpolicy/rbacpolicy.go`, `EnforceClaims`, at v3.6.3
- `argo-cd` `server/metrics/metrics.go`, `NewMetricsServer`, at v3.6.3
- `argo-cd` `util/session/sessionmanager.go`, `Create`, `signClaims`, `Parse`, `VerifyUsernamePassword`, `VerifyToken`, `WithAuthMiddleware`, at v3.6.3
- `argo-cd` `util/session/state.go` (revocation list in Redis), at v3.6.3
- `argo-cd` `util/http/http.go`, `SetTokenCookie`, `MakeCookieMetadata`, `splitCookie`, at v3.6.3
- `argo-cd` `util/oidc/oidc.go`, `HandleLogin`, `HandleCallback`, at v3.6.3
- `argo-cd` `util/rbac/rbac.go`, `Enforcer`, `EnforceErr`, `enforce`, resource and action constants, `DefaultScopes`, at v3.6.3
- `argo-cd` `util/security/rbac.go`, `RBACName`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `InitializeSettings`, `loadTLSCertificate`, `GetMaxWebhookPayloadSize`, at v3.6.3
- `argo-cd` `util/settings/accounts.go`, account capabilities, at v3.6.3
- `argo-cd` `util/grpc/logging.go`, `useragent.go`, `json.go`, at v3.6.3
- `argo-cd` `pkg/apiclient/apiclient.go`, `MaxGRPCMessageSize`, `MetaDataTokenKey`, `jwtCredentials`; `pkg/apiclient/grpcproxy.go`, at v3.6.3
- `argo-cd` `common/common.go`, `AuthCookieName`, endpoint constants, `MinClientVersion`, `ArgoCDUserAgentName`, at v3.6.3
- `argo-cd` `docs/developer-guide/architecture/authz-authn.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml`, `argocd-cm.yaml`, `webhook.md`, `tls.md`, `ingress.md`, `feature-maturity.md` at v3.6.3
- `grpc-gateway` v1.16.0 `runtime/mux.go`, `DefaultHeaderMatcher`; `runtime/context.go`, `AnnotateContext`, `isPermanentHTTPHeader`; `runtime/errors.go`, `HTTPStatusFromCode`
- `go-grpc-middleware` v2.3.4 `interceptors/auth/auth.go`, `UnaryServerInterceptor`

## Key takeaways

- One port (8080) multiplexes gRPC, gRPC-Web, REST and the UI with cmux; TLS mode redirects plain HTTP with a 307, insecure mode is for TLS-terminating ingresses. Metrics are on 8083.
- REST is grpc-gateway over a loopback gRPC call into the same server, so REST and gRPC share one authentication and authorization path.
- Authentication is a gRPC interceptor. Tokens come from metadata `token`, then `Authorization: Bearer`, then the `argocd.token` cookie. `iss: argocd` tokens are HMAC-verified with `server.secretkey`; others are verified against the OIDC provider.
- Health, version, session and settings `Get` bypass mandatory authentication through `AuthFuncOverride`; everything else needs a valid token unless anonymous access is enabled.
- Authorization is explicit in each service method through Casbin-based RBAC, with project policies, default role, subject and scoped groups, and deliberate hiding of whether an Application exists.
- Content-type enforcement is the CSRF defence for the REST API; `--insecure` drops the cookie's `Secure` flag; payload logs can contain secrets.
- Changing URL, SSO or webhook secrets restarts the listeners in-process.

## Common misconceptions

- **"REST and gRPC are separate APIs with separate security."** REST is a translation layer that calls the gRPC server over loopback.
- **"`--disable-auth` only turns off login."** It also disables RBAC enforcement entirely.
- **"Anonymous access gives read-only access."** It gives exactly what `policy.default` grants, which may be nothing or may be too much.
- **"The API server applies manifests when I click Sync."** It writes `operation` on the Application; the controller applies.
- **"A 404 means the Application does not exist."** It can also mean you lack access to it in the project you named.
- **"`server.metrics.listen.address` restricts the metrics port."** Not at v3.6.3; the metrics listener uses the main listen address.

## Self-check questions

1. Trace a REST call from the browser to the service method. Why do the gRPC interceptors run for it?
2. In which order does `getToken` look for a token, and in what form does the cookie reach it?
3. How does `VerifyToken` decide whether to check an HMAC signature or call the OIDC provider, and why is reading `iss` from an unverified token safe here?
4. Which services or methods can be called without a valid token, and what does each return to an anonymous caller?
5. Why does the API server return `NotFound` instead of `PermissionDenied` when a user names a project they do not have access to the app in?
6. What happens to the API server process when you change `url` in `argocd-cm`?
7. Why does the server require `Content-Type: application/json` on POST requests?

> [!success]- Answers
> 1. HTTP server, `/api/` handler chain, grpc-gateway, then a gRPC client call over the loopback connection created in `Listen` to `localhost:8080`, back through cmux into the gRPC server. Because it is a real gRPC call, the full interceptor chain, including `Authenticate`, runs.
> 2. gRPC metadata `token`; then `authorization: Bearer <jwt>` (only if it parses as a JWT); then the `argocd.token` cookie, which grpc-gateway forwards as metadata `grpcgateway-cookie`, joined from chunks.
> 3. It reads `iss` without verification only to choose the verifier. A forged `iss: argocd` still has to pass HMAC verification with `server.secretkey`; any other issuer has to pass OIDC signature verification against the configured provider. Lying about the issuer only selects a check the attacker cannot pass.
> 4. gRPC health (always); `VersionService` (only the version string when not logged in); `SessionService` (login, logout, `GetUserInfo` showing `loggedIn: false`); `SettingsService/Get` (a reduced settings set without banners, resource overrides or the controller namespace). Plus unauthenticated HTTP routes such as `/healthz`, `/api/webhook`, `/api/badge` when enabled, `/swagger-ui`, the CLI download and the UI's static files.
> 5. So that "exists but you cannot see it" and "does not exist" are indistinguishable; otherwise the error code would let anyone probe for Application names in projects they cannot access.
> 6. `watchSettings` notices the change, logs `url modified. restarting`, and sends a `GracefulRestartSignal`. `Run` shuts down its servers and the loop in `NewCommand` listens and runs again in the same process; the pod is not restarted.
> 7. Browsers can send cross-site form posts with `application/x-www-form-urlencoded`, `multipart/form-data` or `text/plain` without a preflight, and would attach the `argocd.token` cookie if the SameSite rules allow it. Requiring `application/json` forces a CORS preflight that the server does not approve, which blocks CSRF against the cookie-authenticated API.

## Exercises

1. Read `newGRPCServer` and list the unary interceptors. For each, say what would break or leak if it were removed or moved before `Authenticate`.
2. Read `getAppEnforceRBAC` and write a table of the four cases (project given or not, access or not) with the response code for an existing and a missing app.
3. Your ingress terminates TLS and forwards HTTP/1.1 only. Design the Argo CD and ingress configuration so that the UI, the CLI (with and without `--grpc-web`) and webhooks all work, and decide where HTTP-to-HTTPS redirection happens.
4. Write the Casbin policy lines that let a CI project role sync only apps in `team-asha` and nothing else, then predict the result of `argocd account can-i sync applications team-asha/guestbook-staging` with that token.
5. Read the metrics-address code described in the warning above and draft a short bug report: expected behaviour, actual behaviour, and the two lines involved.

## What changed in your mental model?

Before: the API server is a web backend for the UI. After: it is a gRPC server with three skins (native gRPC, gRPC-Web, and REST through a loopback gateway), one interceptor chain doing authentication, and authorization coded into every method. It never reconciles; it authenticates people, checks policy, and turns intent into Kubernetes writes, while guarding the most sensitive Secrets in the installation.

## Can you explain this to a teammate?

A teammate gets `permission denied` from a CI script that works from their laptop. Explain in two minutes how the API server finds and verifies the token, which identity and groups it ends up with, and how to check what that identity is allowed to do.

## Red-team this design

> A team exposes `argocd-server` publicly with `server.insecure: "true"` behind a load balancer that accepts both HTTP and HTTPS, sets `server.api.content.types: ""` because a legacy tool posts form data, enables `users.anonymous.enabled: "true"` with `policy.default: role:readonly` so dashboards work without login, leaves webhook secrets unset, and pipes API server logs to a shared logging tenant.

What can go wrong?

> [!success]- Discussion
> - **HTTP accepted plus `--insecure`:** the session cookie lacks `Secure`, so any HTTP request to the host can carry it in cleartext. Redirect HTTP to HTTPS at the load balancer.
> - **Content-type enforcement disabled:** cookie-authenticated POSTs become possible from other sites with simple forms, so a logged-in admin visiting a malicious page could trigger syncs or deletions (CSRF). The server logs a high-severity warning at startup for exactly this. Fix the legacy tool instead.
> - **Anonymous with `role:readonly`:** every Application spec, every resource manifest the UI can show, project definitions and repository URLs become public. `role:readonly` is broad. Use authenticated read access or a narrow custom default role.
> - **No webhook secrets on a public endpoint:** anyone can trigger refreshes for apps by repository URL, causing load on the repo server and Git provider. Configure secrets and keep `webhook.maxPayloadSizeMB` low.
> - **Shared log tenant:** payload logs include full request bodies for non-sensitive methods, and claims. Treat API server logs as sensitive data.

## Common interview and system-design question

*"How would you design authentication and authorization for a GitOps control plane's API that serves a web UI, a CLI and CI systems?"* A strong answer, using Argo CD as the reference: one server, one interceptor chain for authentication shared by gRPC and a REST gateway; tokens accepted from a cookie for browsers (HttpOnly, SameSite, Secure) and from bearer headers for machines; short-lived human sessions with renewal and revocation, SSO through OIDC with PKCE and state, scoped machine tokens per project; authorization evaluated per method with a policy engine against project-scoped resources, with care not to leak existence; CSRF defended by content-type enforcement; and the server never holding reconcile logic, only writing intent to the declarative store. Strong candidates mention signing-key rotation consequences, rate limiting of logins, and the risk of logging request payloads.

## What to build next

Read [[04 - The Repo Server]] next, the component the API server calls for manifests and repository validation. For the policy side of this chapter, jump ahead to [[02 - The RBAC Model and Policy Language]] and [[04 - SSO in Argo CD]].

**Next:** [[04 - The Repo Server]]
