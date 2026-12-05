#iam-ory #reference #kratos

# Ory CLI, API and config cheatsheet

> [!abstract] What you will learn
> - Every port, listener and API group of Kratos, Hydra, Keto and Oathkeeper v26.2.0, and which of them authenticate their callers (almost none).
> - Every command and the useful flags of the four command-line tools, read from the v26.2.0 binaries' own `--help`, including the hidden `migrate` command.
> - The configuration keys you will touch first for each component, with their schema defaults, and how any key becomes an environment variable.
> - The production gotchas this book captured: `log.level` spelled differently per component, admin listeners bound to every interface without authentication, Helm-chart-generated secrets that change on upgrade, and the order in which secrets must be rotated.
> - Where each fact was verified, and which chapter shows the captured evidence.

This page is for lookups. The components are introduced in [[01 - The Ory Ecosystem Map]]. OAuth 2.0 and OpenID Connect endpoint parameters are in [[01 - OAuth and OIDC Parameter Cheatsheet]]; error messages and status codes are in [[07 - Identity Errors and Status Codes]].

Sources and method (2026-11-29): command trees and flags come from `--help` of the v26.2.0 builds (Kratos and Hydra built from the `v26.2.0` tag with `-tags sqlite`; Keto and Oathkeeper from the `oryd/keto:v26.2.0` and `oryd/oathkeeper:v26.2.0` images, which report build commits `e4393662` and `c84dbe07`). `demos/build-ory.sh` now builds all four (Kratos, Hydra, Keto and Oathkeeper) from the `v26.2.0` tag with SQLite support and the version stamped in. Configuration keys and defaults come from the embedded schemas: Kratos `embedx/config.schema.json`, Hydra `spec/config.json`, Keto `embedx/config.schema.json`, Oathkeeper `spec/config.schema.json`, and the shared logging schema `oryx/logrusx/config.schema.json`. Routes come from each repository's handler files at the tag. Rows marked "verified" were run on 2026-11-29 against those binaries.

## Ports and listeners

| Component | Listener | Default port | Default bind | Authentication of callers | What lives there | Chapter |
|---|---|---|---|---|---|---|
| Kratos | Public | 4433 | All interfaces (`serve.public.host` default `0.0.0.0`) | Session cookie or session token, per endpoint | Self-service flows, `/sessions/whoami`, logout, schemas | [[03 - Self-Service Flows Explained]] |
| Kratos | Admin | 4434 | All interfaces (`0.0.0.0`) | **None** | `/admin/identities`, `/admin/sessions`, recovery links and codes, courier messages | [[10 - Admin APIs and Identity Management]] |
| Hydra | Public | 4444 | All interfaces when `serve.public.host` is unset (verified) | OAuth client authentication on the token endpoint | `/oauth2/auth`, `/oauth2/token`, `/userinfo`, discovery, JWKS, logout, device flow | [[01 - What Hydra Is]] |
| Hydra | Admin | 4445 | All interfaces when `serve.admin.host` is unset (verified) | **None** | Clients, keys, login/consent/logout requests, introspection, token deletion, trust grants | [[03 - The Login and Consent Challenge Flow]] |
| Hydra CLI | `perform authorization-code` callback | 4446 | `127.0.0.1` | | Redirect URI `http://127.0.0.1:4446/callback` (`cmd_perform_authorization_code.go`) | [[04 - Authorization Code with PKCE in Hydra]] |
| Keto | Read (REST and gRPC) | 4466 | All interfaces (`serve.read.host` default empty) | **None** | Check, expand, list, namespaces | [[08 - Keto APIs, Deployment and Testing]] |
| Keto | Write (REST and gRPC) | 4467 | All interfaces | **None** | `/admin/relation-tuples` | [[08 - Keto APIs, Deployment and Testing]] |
| Keto | Metrics | 4468 | All interfaces | None | `/metrics/prometheus` | [[08 - Keto APIs, Deployment and Testing]] |
| Keto | OPL syntax | 4469 | All interfaces | None | `/opl/syntax/check` | [[04 - The Ory Permission Language]] |
| Oathkeeper | Proxy | 4455 | All interfaces (`serve.proxy.host` default empty) | Whatever the matched rule's authenticators require | Reverse proxy to upstreams | [[01 - What Oathkeeper Is]] |
| Oathkeeper | API | 4456 | All interfaces | **None** in the handlers (`api/*.go`) | `/decisions` (forward-auth), `/rules`, `/.well-known/jwks.json`, health | [[03 - Edge Authentication Patterns]] |
| Polis | HTTP | Set by deployment | | Admin API `/api/v1/...` needs `Authorization: Api-Key <JACKSON_API_KEYS>` | SAML/OIDC connections, OAuth endpoints, directory sync | [[01 - Ory Polis - Enterprise SSO as OAuth]] |

Every Ory server also answers `GET /health/alive` (process up) and `GET /health/ready` (database reachable) from the shared `oryx/healthx` package. Kratos mounts them on both ports and adds `/version` and `/metrics/prometheus` on the admin port (`driver/registry_default.go`); the Hydra chart's probes call them on the admin port ([[10 - Hydra Configuration, Database and Deployment]]).

## Production gotchas

| Gotcha | What happens | Do this | Evidence |
|---|---|---|---|
| Admin listeners have no authentication | Anyone who reaches Kratos 4434 can read identities, export password hashes (`include_credential=password`) and decrypted social-login tokens, and mint recovery links. Anyone who reaches Hydra 4445 can accept a login for any subject, create clients and introspect any token. Anyone who reaches Keto 4467 can grant any permission. Verified: `GET /admin/identities` and `GET /admin/clients` with no credentials both returned 200 | Bind admin listeners to `127.0.0.1` or a private interface (`serve.admin.host`), add Kubernetes NetworkPolicy, never route them through an ingress; put an authenticating proxy in front if many callers need them | [[10 - Admin APIs and Identity Management]], [[03 - Threat Model - OAuth Clients]], [[12 - Threat Model - Privileged and Admin Users]] |
| Admin listeners bind to every interface by default | A pod or VM exposes the admin API on its network address, not just loopback | Set `serve.admin.host` explicitly; for Kratos the schema default is `0.0.0.0`, and for Hydra an unset host listened on `*` (verified) | [[09 - Running Ory on Kubernetes]] |
| `log.level` spelling differs | Kratos accepts `warning` and **rejects** `warn`; Hydra, Keto and Oathkeeper accept `warn` and **reject** `warning`. The process exits at startup with `value must be one of ...`. The `LOG_LEVEL` environment variable is validated the same way, so one shared `LOG_LEVEL=warn` stops Kratos (all verified) | Set the level per component; copy the name from that component's schema | [[06 - Reading Ory Logs and Errors]], [[08 - Keto APIs, Deployment and Testing]] |
| Helm charts generate secrets | Kratos and Hydra charts 0.65.0 fill missing secrets with `randAlphaNum 32` in a `pre-install, pre-upgrade` hook Secret with `before-hook-creation`; captured against a live API server, every `helm upgrade` replaced the Secret with new values and rolled the pods: everyone is logged out, Hydra's stored keys become undecryptable | Provide secrets yourself: an existing Secret (`secret.enabled: false`, `secret.nameOverride`) or explicit values | [[09 - Running Ory on Kubernetes]], [[14 - Running and Debugging Kratos]], [[10 - Hydra Configuration, Database and Deployment]] |
| Secrets rotated in one step | The first secret in a list encodes, every secret decodes. Changing `[A]` to `[B, A]` during a rolling update makes old pods reject cookies minted by new pods | Three deploys: `[A, B]` everywhere, then `[B, A]`, wait at least `session.lifespan` and link lifespans, then `[B]`. Emergency after a leak: straight to `[B]` and accept the logouts | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| Secrets left empty | Kratos generates a random secret per process when `secrets.cookie` and `secrets.default` are empty; Hydra generates `secrets.system` if none is provided | Always set them, identical on every replica | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| Hydra `secrets.system` differs between replicas | Tokens from one replica are `active=false` at the others, and that replica's JWKS returns 500 | One Secret for all replicas; rotation with `SECRETS_SYSTEM="<new>,<old>"` | [[10 - Hydra Configuration, Database and Deployment]] |
| `--dev` in production | Cookies lose `Secure`, Hydra accepts an `http` issuer and suffixes cookie names with `_dev` | Never pass `--dev` outside a laptop | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| `serve.public.base_url` unset (Kratos) | URLs in flows and emails use the pod's hostname | Set it to the public HTTPS URL | [[11 - Kratos Configuration Walkthrough]] |
| `migrate` is missing from `--help` | `kratos --help` and `hydra --help` do not list `migrate`, because its only child `sql` is deprecated (cobra hides it); the command still works | Use `kratos migrate sql up -e --yes` and `hydra migrate sql up -e --yes`. Bare `migrate sql` runs the up migrations but is deprecated (Kratos's message even points to itself); the Hydra chart's migration Job still uses `migrate sql -e --yes` | `cmd/migrate/sql.go` (Kratos), `cmd/migrate_sql.go` (Hydra); [[10 - Databases, Migrations and Backups]] |
| Hydra tables grow forever | Expired tokens, flows and requests are never deleted by the server | Schedule `hydra janitor` (the chart can render a CronJob); for Kratos, `kratos cleanup sql` | [[10 - Hydra Configuration, Database and Deployment]], [[12 - Kratos Persistence and Database Model]] |
| Secrets in logs | Kratos logs session cookies on CSRF failures (warn); its `debug` and the chart's courier at `trace` log message subjects containing one-time codes; Oathkeeper logs every config value at startup, including `client_secret` | Production level `info`; scrub logs in the shipper; keep secrets in env vars and treat logs as sensitive | [[06 - Reading Ory Logs and Errors]], [[06 - CSRF]] |
| Keto CLI against a plain-text port | `keto check` and `keto relation-tuple` speak gRPC with TLS by default | Add `--insecure-disable-transport-security` for plain text inside a private network | [[08 - Keto APIs, Deployment and Testing]] |
| Hydra PKCE not enforced | Public clients can run the code flow without PKCE | `oauth2.pkce.enforced_for_public_clients: true` (or `enforced: true`) | [[04 - Authorization Code with PKCE in Hydra]] |

## Environment variables

Every configuration key can be set from the environment: upper-case the key and replace `.` with `_` (`oryx/configx/koanf_env.go` lower-cases the variable name and turns `_` into `.` before matching it against the schema's paths). Examples: `DSN`, `SECRETS_SYSTEM`, `SERVE_PUBLIC_BASE_URL`, `URLS_SELF_ISSUER`, `LOG_LEVEL`, `SQA_OPT_OUT=true`. String arrays accept comma-separated values (`SECRETS_SYSTEM="new,old"`, captured in [[10 - Hydra Configuration, Database and Deployment]]). Environment variables override the configuration file ([[06 - Reading Ory Logs and Errors]]). `-c` / `--config` takes several files; later files overwrite earlier ones (each tool's help text).

## Kratos

### Kratos CLI

Commands that call the admin API take `-e, --endpoint` (or `KRATOS_ADMIN_URL`), `--format table|json|yaml|json-pretty|jsonpath|jsonpointer` and `-q`.

| Command | Does | Useful flags | Chapter |
|---|---|---|---|
| `kratos serve` | Runs public and admin listeners | `-c file`, `--dev`, `--watch-courier` (run the mail courier in-process), `--sqa-opt-out` | [[14 - Running and Debugging Kratos]] |
| `kratos courier watch` | Runs the message courier as its own process | `--expose-metrics-port` | [[14 - Running and Debugging Kratos]] |
| `kratos migrate sql up [dsn]` | Applies pending migrations (hidden from `--help`) | `-e` read `DSN`, `-y/--yes` no prompt | [[12 - Kratos Persistence and Database Model]] |
| `kratos migrate sql status` / `down` | Shows status / rolls back | `--block` wait until applied (status); `--steps N` (down) | [[10 - Databases, Migrations and Backups]] |
| `kratos cleanup sql [dsn]` | Deletes expired flows, sessions and other rows | `--keep-last <duration>`, `-b/--database.cleanup.batch_size` (default 100); `-e` defaults to **true** here | [[12 - Kratos Persistence and Database Model]] |
| `kratos list identities` | Lists identities | `--page-size` (default 100), `--page-token` | [[10 - Admin APIs and Identity Management]] |
| `kratos get identity <id>...` | Reads identities | `-i, --include-credentials oidc` includes third-party tokens | [[10 - Admin APIs and Identity Management]] |
| `kratos delete identity <id>...` | Deletes identities (and their sessions) | | [[10 - Admin APIs and Identity Management]] |
| `kratos import identities <file.json>...` | Creates identities from JSON, including hashed passwords | | [[09 - Sync vs Federation vs Authenticating Against LDAP]] |
| `kratos validate identity <file.json>...` | Validates local identity files against the API payload format and the identity schema fetched from the running Kratos | `-e` | [[10 - Admin APIs and Identity Management]] |
| `kratos hashers argon2 calibrate <req/min>` | Finds Argon2 parameters for a target login rate | `--dedicated-memory`, `--min-duration`, `--max-concurrent` | [[05 - Passwords Done Right]] |
| `kratos hashers argon2 hash <pw>...` / `load-test` | Hashes / load-tests with given parameters | `--memory`, `--iterations`, `--parallelism` | [[05 - Passwords Done Right]] |
| `kratos lint lint` / `kratos format jsonnet` | Lint / format Jsonnet mappers | `-w` write back | [[07 - Social Sign-In and Account Linking]] |
| `kratos remote status` / `version` | Health and version of a running instance | `-e` | [[14 - Running and Debugging Kratos]] |

### Kratos API

| Method and path | Port | Purpose | Chapter |
|---|---|---|---|
| `GET /self-service/{login,registration,settings,recovery,verification}/browser` | Public | Start a browser flow (302 to your UI with `?flow=`) | [[03 - Self-Service Flows Explained]] |
| `GET /self-service/{...}/api` | Public | Start an API (native app) flow | [[03 - Self-Service Flows Explained]] |
| `GET /self-service/{...}/flows?id=` | Public | Fetch a flow to render its `ui.nodes` | [[13 - Building a Frontend for Kratos]] |
| `POST /self-service/{login,registration,...}?flow=` | Public | Submit a flow | [[04 - Registration and Login]] |
| `GET /self-service/errors?id=` | Public | Fetch a user-facing error | [[14 - Running and Debugging Kratos]] |
| `GET /self-service/logout/browser`, then `GET /self-service/logout?token=` | Public | Browser logout (create URL, then follow it) | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `DELETE /self-service/logout/api` | Public | Native logout with the session token | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `GET /sessions/whoami` | Public | Session check (cookie, `X-Session-Token` or `Authorization: Bearer`) | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `GET`/`DELETE /sessions`, `DELETE /sessions/{id}` | Public | The user's own other sessions | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `GET /self-service/methods/oidc/callback/{provider}` | Public | Social sign-in redirect URI | [[07 - Social Sign-In and Account Linking]] |
| `GET /schemas`, `GET /schemas/{id}` | Public | Identity schemas | [[02 - Identity Schemas and Traits]] |
| `GET`/`POST`/`PATCH /admin/identities`, `GET`/`PUT`/`PATCH`/`DELETE /admin/identities/{id}` | Admin | Identity CRUD, batch create (`PATCH`, up to 1,000) | [[10 - Admin APIs and Identity Management]] |
| `GET /admin/identities/by/external/{externalID}` | Admin | Lookup by your own key | [[10 - Admin APIs and Identity Management]] |
| `DELETE /admin/identities/{id}/credentials/{type}` | Admin | Remove one credential type | [[10 - Admin APIs and Identity Management]] |
| `GET`/`DELETE /admin/identities/{id}/sessions` | Admin | List or revoke one identity's sessions | [[06 - Offboarding Done Completely]] |
| `GET /admin/sessions`, `GET`/`DELETE /admin/sessions/{id}`, `PATCH /admin/sessions/{id}/extend` | Admin | Sessions across identities; the only way to extend | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `POST /admin/recovery/link`, `POST /admin/recovery/code` | Admin | Issue recovery for an identity | [[06 - Recovery and Verification]] |
| `GET /admin/courier/messages`, `.../{msgID}` | Admin | Outbox | [[14 - Running and Debugging Kratos]] |

Calling an admin path on the public port (and some public paths on the admin port) answers with a redirect to the other listener (`redir.RedirectToAdminRoute` in the handlers), not an error.

### Kratos config keys

| Key | Default (schema) | Note | Chapter |
|---|---|---|---|
| `dsn` | none | `memory`, `sqlite://`, `postgres://`, `mysql://`, `cockroach://`; prefer the `DSN` env var | [[12 - Kratos Persistence and Database Model]] |
| `serve.public.base_url` / `serve.admin.base_url` | none | Public HTTPS URL; required in practice | [[11 - Kratos Configuration Walkthrough]] |
| `serve.public.port` / `serve.admin.port` | 4433 / 4434 | | [[11 - Kratos Configuration Walkthrough]] |
| `serve.public.host` / `serve.admin.host` | `0.0.0.0` | Narrow the admin host | [[11 - Kratos Configuration Walkthrough]] |
| `serve.public.cors.enabled` | `false` | | [[05 - CORS]] |
| `secrets.cookie`, `secrets.cipher`, `secrets.default`, `secrets.pagination` | none | Lists; first encodes. `secrets.cipher` entries exactly 32 characters | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| `ciphers.algorithm` | `noop` | `aes` or `xchacha20-poly1305` encrypt the social-login tokens Kratos stores (`selfservice/strategy/oidc/strategy.go`); `noop` stores them unencrypted | [[11 - Kratos Configuration Walkthrough]] |
| `identity.default_schema_id`, `identity.schemas` | `default` | | [[02 - Identity Schemas and Traits]] |
| `selfservice.default_browser_return_url`, `selfservice.allowed_return_urls` | none | `allowed_return_urls` is prefix-matched ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) | [[11 - Kratos Configuration Walkthrough]] |
| `selfservice.flows.*.ui_url` | Ory fallback pages | Point at your UI | [[13 - Building a Frontend for Kratos]] |
| `selfservice.flows.*.lifespan` | `1h` | | [[03 - Self-Service Flows Explained]] |
| `selfservice.flows.registration.enabled` | `true` | | [[04 - Registration and Login]] |
| `selfservice.flows.{verification,recovery}.enabled` | `false` | `use: code` (default) or `link` | [[06 - Recovery and Verification]] |
| `selfservice.methods.password.enabled`, `code.enabled`, `profile.enabled` | `true` | | [[04 - Registration and Login]] |
| `selfservice.methods.{totp,lookup_secret,webauthn,passkey,oidc,link}.enabled` | `false` | | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `session.lifespan` | `24h` | No idle timeout exists | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `session.earliest_possible_extend` | none | | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `session.whoami.required_aal` | `highest_available` | `aal1` or `highest_available` | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `session.cookie.name`, `.persistent`, `.same_site`, `.domain` | `ory_kratos_session`, `true`, (inherits `cookies.same_site` `Lax`) | | [[03 - Cookies in Depth]] |
| `hashers.algorithm` | `bcrypt` (cost 12) | `argon2` (128MB, 1 iteration) | [[05 - Passwords Done Right]] |
| `courier.delivery_strategy`, `courier.smtp.connection_uri` | `smtp`, none | | [[06 - Recovery and Verification]] |
| `security.account_enumeration.mitigate` | `false` | | [[04 - Registration and Login]] |
| `clients.http.disallow_private_ip_ranges` | `false` | "Disallow all outgoing HTTP calls to private IP ranges" (SSRF protection for webhooks and provider fetches) | [[09 - Hooks, Webhooks and Customization]] |
| `log.level` | `info` | `trace debug info warning error fatal panic` | [[06 - Reading Ory Logs and Errors]] |
| `log.format` | (text) | `json`, `text` | [[06 - Reading Ory Logs and Errors]] |

## Hydra

### Hydra CLI

Client commands take `-e, --endpoint` (or `ORY_SDK_URL`), `-H 'Header: value'`, `--skip-tls-verify` (never in production), `--format` and `-q`. The CLI appends the full path (`/admin/...` or `/oauth2/...`) to the endpoint, so point `-e` at the **admin** port for `create`, `get`, `list`, `update`, `delete`, `import` and `introspect`, and at the **public** port for `perform` and `revoke`.

| Command | Does | Useful flags | Chapter |
|---|---|---|---|
| `hydra serve all` / `public` / `admin` | Both listeners in one process, or one each | `-c`, `--dev`, `--sqa-opt-out` | [[10 - Hydra Configuration, Database and Deployment]] |
| `hydra migrate sql up [dsn]` | Migrations (hidden from `--help`) | `-e`, `-y`; `status --block`; `down --steps N` | [[10 - Hydra Configuration, Database and Deployment]] |
| `hydra janitor [dsn]` | Deletes expired tokens, requests, grants | `-e`, `--tokens`, `--requests`, `--grants`, `--keep-if-younger`, `--batch-size` (100), `--limit` (10000) | [[10 - Hydra Configuration, Database and Deployment]] |
| `hydra create oauth2-client` | Registers a client; the secret is printed once | `--grant-type` (default `authorization_code`), `--response-type` (default `code`), `--scope`, `--redirect-uri`, `--audience`, `--token-endpoint-auth-method` (default `client_secret_basic`; also `client_secret_post`, `private_key_jwt`, `none`), `--access-token-strategy opaque\|jwt`, `--skip-consent`, `--post-logout-callback`, `--backchannel-logout-callback`, `--file client.json` | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| `hydra get` / `update` / `delete oauth2-client <id>`, `hydra list oauth2-clients` | Client management | `--page-size`, `--page-token` | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| `hydra import oauth2-client <file>...` | Bulk client import | | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| `hydra create jwk <set> [kid]` | Generates a key in a set | `--alg RS256\|RS512\|ES256\|ES512\|EdDSA` (default RS256), `--use sig\|enc` | [[07 - Hydra JWKS and Key Rotation]] |
| `hydra get jwk <set>`, `hydra delete jwk <set>`, `hydra import jwk <set> <file>` | Key set management | `--public`; import needs `--alg` for PEM/DER | [[07 - Hydra JWKS and Key Rotation]] |
| `hydra perform authorization-code` | Runs a code flow with a local callback | `--client-id`, `--client-secret` (or `OAUTH2_CLIENT_ID`/`_SECRET`), `-p` (4446), `--scope` (default `offline,openid`), `--prompt`, `--max-age`, `--audience`, `--no-open`; `--state` forces a state (insecure) | [[04 - Authorization Code with PKCE in Hydra]] |
| `hydra perform client-credentials` | Gets a machine token | `--client-id`, `--client-secret`, `--scope`, `--audience` | [[05 - Client Credentials, Refresh Tokens and Other Grants]] |
| `hydra perform device-code` | Runs the device flow | `--client-id`, `--scope` | [[07 - Device Authorization Flow]] |
| `hydra introspect token <token>` | RFC 7662 introspection (admin API) | `--scope` additionally checks a scope | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| `hydra revoke token <token>` | RFC 7009 revocation (public API) | `--client-id`, `--client-secret` | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| `hydra delete access-tokens <client-id>` | Deletes all access tokens of a client | | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |

### Hydra admin API

Public endpoints (`/oauth2/auth`, `/oauth2/token`, `/userinfo`, discovery, JWKS, `/oauth2/revoke`, `/oauth2/sessions/logout`, device flow) are listed with their parameters in [[01 - OAuth and OIDC Parameter Cheatsheet]].

| Method and path (admin port) | Purpose | Chapter |
|---|---|---|
| `GET`/`POST /admin/clients`, `GET`/`PUT`/`PATCH`/`DELETE /admin/clients/{id}`, `PUT /admin/clients/{id}/lifespans` | Client CRUD and per-client token lifespans | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| `GET /admin/oauth2/auth/requests/login?login_challenge=`, `PUT .../login/accept`, `PUT .../login/reject` | Login challenge | [[03 - The Login and Consent Challenge Flow]] |
| `GET /admin/oauth2/auth/requests/consent?consent_challenge=`, `PUT .../consent/accept`, `PUT .../consent/reject` | Consent challenge | [[03 - The Login and Consent Challenge Flow]] |
| `GET /admin/oauth2/auth/requests/logout?logout_challenge=`, `PUT .../logout/accept`, `PUT .../logout/reject` | Logout challenge | [[08 - Logout in Hydra]] |
| `PUT /admin/oauth2/auth/requests/device/accept` | Device user-code verification | [[07 - Device Authorization Flow]] |
| `DELETE /admin/oauth2/auth/sessions/login?subject=` | End a subject's Hydra login sessions | [[08 - Logout in Hydra]] |
| `GET`/`DELETE /admin/oauth2/auth/sessions/consent?subject=` | List or revoke remembered consents; revoking "invalidates all associated OAuth 2.0 Access Tokens" (`consent/handler.go`), optionally for one `client` | [[04 - Scopes, Consent and Grants]] |
| `POST /admin/oauth2/introspect` | Introspection | [[09 - Introspection and Revocation]] |
| `DELETE /admin/oauth2/tokens?client_id=` | Delete a client's access tokens | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| `GET`/`POST`/`PUT`/`DELETE /admin/keys/{set}[/{kid}]` | JSON Web Key sets (`hydra.openid.id-token`, `hydra.jwt.access-token`) | [[07 - Hydra JWKS and Key Rotation]] |
| `GET`/`POST /admin/trust/grants/jwt-bearer/issuers`, `GET`/`DELETE .../{id}` | Trusted issuers for the RFC 7523 JWT bearer grant | [[05 - Client Credentials, Refresh Tokens and Other Grants]] |

### Hydra config keys

| Key | Default (schema) | Note | Chapter |
|---|---|---|---|
| `dsn` | none | | [[10 - Hydra Configuration, Database and Deployment]] |
| `urls.self.issuer` | none | Must be `https` unless `--dev`; changing it breaks every `iss` check | [[10 - Hydra Configuration, Database and Deployment]] |
| `urls.login`, `urls.consent`, `urls.logout`, `urls.error`, `urls.post_logout_redirect`, `urls.device.verification` | none (fallback pages) | Your login and consent app | [[03 - The Login and Consent Challenge Flow]] |
| `secrets.system` | generated if missing | At least 16 characters; encrypts stored keys and sessions, signs opaque tokens | [[10 - Hydra Configuration, Database and Deployment]] |
| `secrets.cookie` | falls back to `secrets.system` | | [[03 - Cookies in Depth]] |
| `ttl.access_token` / `ttl.id_token` / `ttl.refresh_token` / `ttl.auth_code` | `1h` / `1h` / `720h` / `10m` | Refresh lifetime restarts on every rotation | [[05 - Refresh Tokens and Rotation]] |
| `ttl.login_consent_request` / `ttl.authentication_session` | `30m` / `720h` | `remember_for: 0` in a login accept still sets a 720h session cookie | [[03 - The Login and Consent Challenge Flow]] |
| `strategies.access_token` | `opaque` | `jwt` gives `typ: JWT` tokens with `scp` | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| `strategies.jwt.scope_claim` | `list` | `list`, `string`, `both` | [[11 - JWT Anatomy]] |
| `strategies.scope` | `wildcard` | `exact` or `wildcard` | [[04 - Scopes, Consent and Grants]] |
| `oauth2.pkce.enforced`, `oauth2.pkce.enforced_for_public_clients` | unset (off) | Turn on at least the second | [[04 - Authorization Code with PKCE in Hydra]] |
| `oauth2.hashers.algorithm` | `pbkdf2` | Client-secret hashing; `bcrypt` alternative. The schema warns it "can not be changed once set": existing clients could no longer authenticate | [[15 - API Keys and Service Credentials]] |
| `oauth2.grant.refresh_token.rotation_grace_period` | `0s` | Reuse of a rotated token revokes the family | [[05 - Refresh Tokens and Rotation]] |
| `oauth2.session.encrypt_at_rest` | `true` | | [[10 - Hydra Configuration, Database and Deployment]] |
| `oauth2.expose_internal_errors` | `false` | Keep off in production | [[11 - Common Hydra Mistakes and Debugging]] |
| `oauth2.token_hook`, `oauth2.refresh_token_hook` | none | Add claims at token time | [[05 - Client Credentials, Refresh Tokens and Other Grants]] |
| `oidc.dynamic_client_registration.enabled` | `false` | | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| `oidc.subject_identifiers.supported_types` | `[public]` | `pairwise` needs `pairwise.salt` | [[04 - UserInfo, Claims and Scopes]] |
| `serve.cookies.same_site_mode` / `serve.cookies.secure` | `None` / `false` | `secure` only matters in dev mode; outside dev cookies are always `Secure` | [[03 - Cookies in Depth]] |
| `serve.public.cors.enabled` | off | Enabling it with empty `allowed_origins` reflects any origin with credentials | [[05 - CORS]] |
| `serve.public.tls.allow_termination_from` | none | No practical effect in v26.2.0: checked only behind Hydra's own TLS listener, which accepts only TLS | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| `clients.http.disallow_private_ip_ranges` | `false` | | [[10 - Hydra Configuration, Database and Deployment]] |
| `log.level` / `log.format` | `info` / `text` | `panic fatal error warn info debug trace`; `json`, `json_pretty`, `text` | [[06 - Reading Ory Logs and Errors]] |

## Keto

### Keto CLI

Remote commands take `--read-remote` (default `127.0.0.1:4466`), `--write-remote` (default `127.0.0.1:4467`), `--insecure-disable-transport-security`, `--insecure-skip-hostname-verification`, `--authority`, `--block`, `--format` and `-q`.

| Command | Does | Useful flags | Chapter |
|---|---|---|---|
| `keto serve` | Runs all four listeners | `-c` (default `/home/ory/keto.yml` in the image), `--sqa-opt-out` | [[08 - Keto APIs, Deployment and Testing]] |
| `keto migrate up` / `status` / `down <steps>` | Migrations | `-y`; `status --block` | [[08 - Keto APIs, Deployment and Testing]] |
| `keto check <ns>:<subject> <relation> <ns>:<object>` | One permission check | `-d, --max-depth` | [[05 - Check, Expand, List and Graph Traversal]] |
| `keto expand <relation> <ns>:<object>` | Subject tree | `-d` | [[05 - Check, Expand, List and Graph Traversal]] |
| `keto relation-tuple create` / `delete` | Write tuples from arguments or `-f file\|-` | | [[03 - Namespaces, Relations, Tuples and Subject Sets]] |
| `keto relation-tuple get` | List tuples | `--namespace`, `--object`, `--relation`, `--subject-id`, `--subject-set`, `--page-size`, `--page-token` | [[05 - Check, Expand, List and Graph Traversal]] |
| `keto relation-tuple delete-all` | Delete by query | Same filters plus `--force` | [[08 - Keto APIs, Deployment and Testing]] |
| `keto relation-tuple parse -f file` | Converts the text tuple format to JSON | Pipe into `create -f -` | [[06 - Keto Modeling Cookbook]] |
| `keto status` | Health of a listener | `--endpoint read\|write` | [[08 - Keto APIs, Deployment and Testing]] |

### Keto API and config

| Item | Value | Chapter |
|---|---|---|
| Read REST | `GET`/`POST /relation-tuples/check` (status 200 or 403), `/relation-tuples/check/openapi` (always 200 with `allowed`), `POST /relation-tuples/batch/check`, `GET /relation-tuples/expand`, `GET /relation-tuples`, `GET /namespaces` | [[08 - Keto APIs, Deployment and Testing]] |
| Write REST | `PUT`, `PATCH`, `DELETE /admin/relation-tuples` | [[08 - Keto APIs, Deployment and Testing]] |
| `namespaces.location` | OPL file (`file:///abs/path`, `http(s)://`, `base64://`) | [[04 - The Ory Permission Language]] |
| `namespaces.experimental_strict_mode` | Turn on | [[04 - The Ory Permission Language]] |
| `limit.max_read_depth` / `max_read_width` | Defaults 5 / 100 | [[05 - Check, Expand, List and Graph Traversal]] |
| `limit.max_batch_check_size` | Default 10 | [[08 - Keto APIs, Deployment and Testing]] |
| `secrets.pagination` | Without it, page tokens use a fixed all-zero key | [[08 - Keto APIs, Deployment and Testing]] |
| `log.level` | `warn`, not `warning` | [[08 - Keto APIs, Deployment and Testing]] |

## Oathkeeper

### Oathkeeper CLI

| Command | Does | Useful flags | Chapter |
|---|---|---|---|
| `oathkeeper serve` | Runs proxy and API | `-c`, `--sqa-opt-out` | [[01 - What Oathkeeper Is]] |
| `oathkeeper rules list` / `rules get <id>` | Reads loaded rules from the API | `-e` API URL, `--limit` (20), `--page` | [[02 - Oathkeeper Rules]] |
| `oathkeeper health alive` / `ready` | Health of a running instance | `-e` | [[02 - Oathkeeper Rules]] |
| `oathkeeper credentials generate` | Generates a JWK for the `id_token` mutator | `--alg` (HS, ES, EdDSA, RS, PS families), `--bits`, `--kid` | [[03 - Edge Authentication Patterns]] |

### Oathkeeper API and config

| Item | Value | Chapter |
|---|---|---|
| `/decisions/...` (API port) | Forward-auth decision for a gateway: 200 with mutated headers, or the error handler's status; uses `X-Forwarded-Uri` for the path when present (`api/decision.go`) | [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |
| `GET /rules`, `GET /rules/{id}` | Loaded rules | [[02 - Oathkeeper Rules]] |
| `GET /.well-known/jwks.json` | Public keys of the `id_token` mutator | [[03 - Edge Authentication Patterns]] |
| `access_rules.repositories` | Rule files (`file://`, `http(s)://`, ...) | [[02 - Oathkeeper Rules]] |
| `access_rules.matching_strategy` | `regexp` (default) or `glob` | [[02 - Oathkeeper Rules]] |
| `authenticators.*`, `authorizers.*`, `mutators.*` `.enabled` | All `false` by default; each handler must be enabled globally before a rule can use it | [[02 - Oathkeeper Rules]] |
| `authenticators.jwt.config` | `trusted_issuers` and `target_audience` are checked only when set; `exp` optional; `typ` never checked | [[13 - JWT Validation and Attacks]] |
| `errors.fallback` | `["json"]` | [[02 - Oathkeeper Rules]] |
| `serve.proxy.timeout.read` / `serve.api.timeout.read` | `5s` | [[01 - What Oathkeeper Is]] |
| `log.level` | `warn`, not `warning` | [[06 - Reading Ory Logs and Errors]] |

**Next:** [[07 - Identity Errors and Status Codes]]
