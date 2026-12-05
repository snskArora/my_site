#iam-ory #reference #hydra

# OAuth and OIDC parameter cheatsheet

> [!abstract] What you will learn
> - Every endpoint an OAuth 2.0 authorization server and an OpenID Connect provider expose, with Ory Hydra v26.2.0's actual path for each.
> - The authorization request, authorization response, token request and token response parameters, each with its requirement level and the specification section that defines it.
> - Every standard error code (authorization endpoint, token endpoint, resource server, device flow, DPoP, step-up), what it means and which HTTP status goes with it.
> - Discovery metadata, client authentication methods, scopes and logout parameters on one page.
> - Exactly where Hydra v26.2.0 deviates from the specifications, and which chapter shows the captured evidence.

This page is for lookups. OAuth 2.0 (the delegation framework of RFC 6749, in which a client obtains an access token for an API) is explained in [[01 - The Problem OAuth Solves]]; OpenID Connect (OIDC, the identity layer on top of OAuth that adds the ID token and the UserInfo endpoint) in [[01 - What OIDC Adds to OAuth]]. Each row links the chapter that explains it. The "Ory v26.2.0" column is filled only where Hydra behaves differently from the specification or where it adds a rule of its own; every entry there was verified in the Hydra v26.2.0 source (paths relative to the `ory/hydra` repository at tag `v26.2.0`, which vendors the fosite OAuth library under `fosite/`) or captured in the linked chapter's demo.

Requirement levels follow the specifications: REQUIRED, RECOMMENDED and OPTIONAL are the words the spec uses, not this book's opinion. Where current security guidance (RFC 9700, the OAuth 2.0 Security Best Current Practice of January 2025) is stricter, the "Spec says" column says so.

## Endpoints

| Endpoint | Purpose | Defined in | Hydra v26.2.0 path | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|---|
| Authorization | Front-channel (through the browser) request for a code; user authentication and consent happen here | [RFC 6749 §3.1](https://www.rfc-editor.org/rfc/rfc6749#section-3.1); OIDC allows GET and POST ([OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)) | `GET`/`POST /oauth2/auth` (public port 4444) | Redirects the browser to your login and consent apps, which accept or reject over the admin API | [[03 - The Login and Consent Challenge Flow]] |
| Token | Back-channel (server to server) exchange of a grant for tokens | [RFC 6749 §3.2](https://www.rfc-editor.org/rfc/rfc6749#section-3.2), `POST` only | `POST /oauth2/token` | The Go handler is named `oauth2TokenExchange` (`oauth2/handler.go`); that name does not mean RFC 8693 token exchange, which Hydra lacks | [[08 - Token Exchange]] |
| Redirection (client) | Where the authorization server sends the browser back | [RFC 6749 §3.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-3.1.2) | Registered per client in `redirect_uris` | Exact string match, except that a loopback IP literal may use any port | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| UserInfo | Returns claims about the user for an access token | [OIDC Core §5.3](https://openid.net/specs/openid-connect-core-1_0.html#UserInfo) | `GET`/`POST /userinfo` | Still accepts the token in a query parameter, which [RFC 9700 §4.3.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.3.2) tells clients never to do | [[04 - UserInfo, Claims and Scopes]], [[01 - OAuth 2.1 and the Consolidated Rules]] |
| Discovery (OIDC) | JSON document describing the provider | [OIDC Discovery §4](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfig): issuer + `/.well-known/openid-configuration` | `/.well-known/openid-configuration` | Lists `plain` in `code_challenge_methods_supported` but refuses it (see PKCE below) | [[03 - Discovery, JWKS and Key Rotation]] |
| Discovery (OAuth) | Same idea for plain OAuth servers | [RFC 8414 §3](https://www.rfc-editor.org/rfc/rfc8414#section-3): `/.well-known/oauth-authorization-server` | Same path, same handler (`discoverOidcConfiguration`) | Identical document on both paths | [[03 - Discovery, JWKS and Key Rotation]] |
| JWKS | Public signing keys (JSON Web Key Set) | `jwks_uri` metadata; format [RFC 7517 §5](https://www.rfc-editor.org/rfc/rfc7517#section-5) | `/.well-known/jwks.json` | Signs with a new key as soon as it exists; response is `Cache-Control: no-store` | [[07 - Hydra JWKS and Key Rotation]] |
| Introspection | Resource server asks "is this token active, and what is it?" | [RFC 7662 §2](https://www.rfc-editor.org/rfc/rfc7662#section-2); the endpoint MUST require some form of authorization | `POST /admin/oauth2/introspect` (admin port 4445) | On the admin API, which has no authentication of its own: protect it at the network layer. Not listed in discovery | [[09 - Introspection and Revocation]], [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| Revocation | Client tells the server a token is no longer needed | [RFC 7009 §2](https://www.rfc-editor.org/rfc/rfc7009#section-2) | `POST /oauth2/revoke` | Listed in discovery as `revocation_endpoint` | [[09 - Introspection and Revocation]] |
| Device authorization | Input-constrained device gets a `device_code` and `user_code` | [RFC 8628 §3.1](https://www.rfc-editor.org/rfc/rfc8628#section-3.1) | `POST /oauth2/device/auth`; user page via `/oauth2/device/verify` | User codes are case-sensitive by default | [[07 - Device Authorization Flow]], [[07 - OAuth for Native Apps and CLIs]] |
| Pushed authorization request (PAR) | Client posts the authorization request first, gets a `request_uri` (201 Created) | [RFC 9126 §2](https://www.rfc-editor.org/rfc/rfc9126#section-2) | None | Not implemented: the vendored fosite has a PAR handler, but Hydra registers no route | [[02 - PAR, JAR and RAR]] |
| End session (RP-initiated logout) | App sends the browser to log out at the provider | [RP-Initiated Logout §2](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RPLogout) | `GET`/`POST /oauth2/sessions/logout` | Revokes no tokens; see logout table | [[08 - Logout in Hydra]] |
| Dynamic client registration | Client registers itself | [RFC 7591 §3](https://www.rfc-editor.org/rfc/rfc7591#section-3) | `POST /oauth2/register` | Off unless `oidc.dynamic_client_registration.enabled` (`driver/config/provider.go`); clients are normally created on the admin API `/admin/clients` | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| Check session iframe | OIDC Session Management polling iframe | OIDC Session Management 1.0 | None | Not implemented | [[07 - Session Management and Logout in OIDC]] |

## Authorization request

Sent by the browser to the authorization endpoint as query parameters (or a form `POST` in OIDC).

| Parameter | Spec says | Defined in | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|
| `response_type` | REQUIRED. `code` for the authorization code flow | [RFC 6749 §4.1.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.1) | Discovery lists `code`, `code id_token`, `id_token`, `token id_token`, `token`, `token id_token code`; the implicit and hybrid ones work only for clients registered for them | [[03 - Authorization Code Flow with PKCE]] |
| `client_id` | REQUIRED | [RFC 6749 §4.1.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.1) | | [[02 - Roles, Clients and Client Authentication]] |
| `redirect_uri` | OPTIONAL in OAuth, REQUIRED in OIDC; must exactly match a registered value ([RFC 9700 §2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1): exact string matching) | [RFC 6749 §3.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-3.1.2), [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Exact match; loopback IP port is flexible ([RFC 8252 §7.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)); private-use schemes without a period are accepted, although RFC 8252 says they SHOULD be rejected | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]], [[07 - OAuth for Native Apps and CLIs]] |
| `scope` | OPTIONAL in OAuth; REQUIRED in OIDC and must contain `openid` | [RFC 6749 §3.3](https://www.rfc-editor.org/rfc/rfc6749#section-3.3), [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | A refresh token is issued only if `offline_access` or `offline` is granted (`GetRefreshTokenScopes`, `fositex/config.go`) | [[04 - Scopes, Consent and Grants]] |
| `state` | RECOMMENDED; opaque value to bind the response to the browser that started the flow (CSRF protection) | [RFC 6749 §4.1.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.1), [§10.12](https://www.rfc-editor.org/rfc/rfc6749#section-10.12) | Effectively REQUIRED: shorter than 8 characters (or missing) fails with the non-standard error `invalid_state` (`fosite/authorize_request_handler.go`, `MinParameterEntropy = 8`) | [[03 - Authorization Code Flow with PKCE]], [[05 - state, nonce and PKCE - Who Protects Against What]] |
| `code_challenge` | PKCE (Proof Key for Code Exchange): the hashed form of a secret the client keeps. Public clients MUST use PKCE, confidential clients RECOMMENDED ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)) | [RFC 7636 §4.3](https://www.rfc-editor.org/rfc/rfc7636#section-4.3) | **Not enforced by default**: `oauth2.pkce.enforced` and `oauth2.pkce.enforced_for_public_clients` are off. Turn on at least the second. For the related code-redemption weakness see the chapter | [[03 - Authorization Code Flow with PKCE]], [[04 - Authorization Code with PKCE in Hydra]] |
| `code_challenge_method` | OPTIONAL, "defaults to `plain` if not present"; `S256` is the only method that does not expose the verifier ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)) | [RFC 7636 §4.3](https://www.rfc-editor.org/rfc/rfc7636#section-4.3) | Only `S256` accepted. `plain` **and a missing method** are refused with `invalid_request` (`fosite/handler/pkce/handler.go`), yet discovery advertises `plain`. Always send `S256` explicitly | [[03 - Discovery, JWKS and Key Rotation]] |
| `nonce` | OPTIONAL in the code flow (REQUIRED in implicit); copied into the ID token to bind it to the browser session | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest), [§15.5.2](https://openid.net/specs/openid-connect-core-1_0.html#NonceNotes) | If present, must be at least 8 characters (`insufficient_entropy`) | [[05 - state, nonce and PKCE - Who Protects Against What]] |
| `response_mode` | OPTIONAL: `query`, `fragment` (OAuth 2.0 Multiple Response Type Encoding Practices), `form_post` (OAuth 2.0 Form Post Response Mode) | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Discovery lists `query`, `fragment`, `form_post` | [[03 - Authorization Code Flow with PKCE]] |
| `prompt` | OPTIONAL, space-separated: `none`, `login`, `consent`, `select_account`; `none` with any other value is an error | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Allowed: `login`, `none`, `consent`, `registration`. **`select_account` is rejected** with `invalid_request` (`GetAllowedPrompts`, `fositex/config.go`). `registration` sends the browser to `urls.registration` | [[03 - The Login and Consent Challenge Flow]] |
| `max_age` | OPTIONAL, seconds since last active authentication; ID token then MUST contain `auth_time`; `max_age=0` equals `prompt=login` | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Enforced; with `prompt=none` an expired session gives `login_required` (`consent/strategy_default.go`) | [[05 - Session Lifetimes, Reauthentication and Step-Up]] |
| `acr_values` | OPTIONAL, requested authentication context classes in order of preference | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Passed to the login app; Hydra never compares the resulting `acr` and does not advertise `acr_values_supported` | [[05 - Step-Up Authentication Challenge]] |
| `id_token_hint` | OPTIONAL, previous ID token as a hint; SHOULD accompany `prompt=none` | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Subject must match the current session, else `login_required` | [[03 - The Login and Consent Challenge Flow]] |
| `login_hint` | OPTIONAL, e.g. the email the user already typed | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Passed to the login app in the login request's `oidc_context` (`flow/consent_types.go`) | [[03 - The Login and Consent Challenge Flow]] |
| `display`, `ui_locales` | OPTIONAL UI hints | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Passed to the login app in `oidc_context` | [[03 - The Login and Consent Challenge Flow]] |
| `claims` | OPTIONAL JSON listing individual claims | [OIDC Core §5.5](https://openid.net/specs/openid-connect-core-1_0.html#ClaimsParameter) | Ignored; your consent app decides which claims go out | [[04 - UserInfo, Claims and Scopes]] |
| `request`, `request_uri` | OPTIONAL signed request object (JWT-Secured Authorization Request, JAR) by value or by reference | [OIDC Core §6](https://openid.net/specs/openid-connect-core-1_0.html#JWTRequests), [RFC 9101](https://www.rfc-editor.org/rfc/rfc9101) | OIDC-style: URL parameters merged, `alg: none` accepted unless the client pins an algorithm, no `aud`/`iss` checks, ignored without `openid` | [[02 - PAR, JAR and RAR]] |
| `resource` | OPTIONAL, absolute URI of the API the token is for (Resource Indicators) | [RFC 8707 §2](https://www.rfc-editor.org/rfc/rfc8707#section-2) | Ignored; Hydra uses its own `audience` parameter, matched against the client's allow-list by path prefix | [[03 - Resource Indicators and Audience]] |
| `authorization_details` | OPTIONAL structured permissions (Rich Authorization Requests, RAR) | [RFC 9396 §2](https://www.rfc-editor.org/rfc/rfc9396#section-2) | Ignored | [[02 - PAR, JAR and RAR]] |
| `dpop_jkt` | OPTIONAL thumbprint binding the code to a DPoP key | [RFC 9449 §10](https://www.rfc-editor.org/rfc/rfc9449#section-10) | Ignored (no DPoP support) | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] |

PKCE values: `code_verifier` is 43 to 128 characters from `[A-Z] [a-z] [0-9] - . _ ~` ([RFC 7636 §4.1](https://www.rfc-editor.org/rfc/rfc7636#section-4.1)); `code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))` for `S256` ([§4.2](https://www.rfc-editor.org/rfc/rfc7636#section-4.2)).

## Authorization response

| Parameter | Spec says | Defined in | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|
| `code` | REQUIRED on success, short-lived, single use | [RFC 6749 §4.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2) | Lifetime `ttl.auth_code` default `10m` (`spec/config.json`); reuse revokes the tokens issued from it | [[03 - Authorization Code Flow with PKCE]] |
| `state` | REQUIRED if the request had one, exact value | [RFC 6749 §4.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2) | | [[05 - state, nonce and PKCE - Who Protects Against What]] |
| `iss` | Issuer identifier, so a client using several servers can detect mix-up attacks; RFC 9700 §2.1 names it as a countermeasure | [RFC 9207 §2](https://www.rfc-editor.org/rfc/rfc9207#section-2) | **Not sent**; RFC 9207 not implemented | [[05 - state, nonce and PKCE - Who Protects Against What]], [[12 - OAuth Attacks and the Security BCP]] |
| `error`, `error_description`, `error_uri` | Error response; never redirect to an invalid `redirect_uri` | [RFC 6749 §4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1) | The redirect carries `error`, `error_description` (with Hydra's hint appended) and `state`; the internal debug text only appears when `oauth2.expose_internal_errors` is on (`fosite/errors.go`, `ToValues`) | [[11 - Common Hydra Mistakes and Debugging]] |

## Token request

Always `POST`, `application/x-www-form-urlencoded`, client authenticated as registered.

| `grant_type` | Other parameters | Defined in | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|
| `authorization_code` | `code` (REQUIRED), `redirect_uri` (REQUIRED if sent in the authorization request, identical), `client_id` (if not authenticating), `code_verifier` (PKCE) | [RFC 6749 §4.1.3](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.3), [RFC 7636 §4.5](https://www.rfc-editor.org/rfc/rfc7636#section-4.5) | Supported | [[04 - Authorization Code with PKCE in Hydra]] |
| `refresh_token` | `refresh_token` (REQUIRED), `scope` (OPTIONAL, may only narrow) | [RFC 6749 §6](https://www.rfc-editor.org/rfc/rfc6749#section-6) | Rotates on every use; reuse of an old one revokes the whole family; lifetime `720h` restarts on each rotation (sliding) | [[05 - Refresh Tokens and Rotation]], [[14 - Access, ID and Refresh Tokens]] |
| `client_credentials` | `scope` (OPTIONAL) | [RFC 6749 §4.4.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.4.2) | Supported; no refresh token | [[06 - Client Credentials]] |
| `urn:ietf:params:oauth:grant-type:device_code` | `device_code`, `client_id` | [RFC 8628 §3.4](https://www.rfc-editor.org/rfc/rfc8628#section-3.4) | Supported | [[07 - Device Authorization Flow]] |
| `urn:ietf:params:oauth:grant-type:jwt-bearer` | `assertion` (a JWT from a trusted issuer), `scope` | [RFC 7523 §2.1](https://www.rfc-editor.org/rfc/rfc7523#section-2.1) | Supported; trust is an admin-API object per issuer (`oauth2/trust/handler.go`) | [[05 - Client Credentials, Refresh Tokens and Other Grants]] |
| `urn:ietf:params:oauth:grant-type:token-exchange` | `subject_token`, `subject_token_type` (REQUIRED); `actor_token`, `actor_token_type`, `requested_token_type`, `resource`, `audience`, `scope` (OPTIONAL) | [RFC 8693 §2.1](https://www.rfc-editor.org/rfc/rfc8693#section-2.1) | **Not implemented** (no handler in `fositex/config.go`) | [[08 - Token Exchange]] |
| `password` | `username`, `password` | [RFC 6749 §4.3.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.3.2); MUST NOT be used per [RFC 9700 §2.4](https://www.rfc-editor.org/rfc/rfc9700#section-2.4) | Not available in open-source Hydra | [[11 - Legacy Grants - Implicit and Password]] |

## Token response

| Member | Spec says | Defined in | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|
| `access_token` | REQUIRED | [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1) | Opaque by default (`ory_at_…`); JWT if `strategies.access_token: jwt` | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| `token_type` | REQUIRED, case-insensitive | [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1), [§7.1](https://www.rfc-editor.org/rfc/rfc6749#section-7.1) | Always `bearer` (lower case); a DPoP proof is ignored, never `DPoP` | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] |
| `expires_in` | RECOMMENDED, seconds | [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1) | Default access token `1h` (`ttl.access_token`) | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| `refresh_token` | OPTIONAL | [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1) | Only with `offline_access`/`offline` granted; default `720h` | [[05 - Refresh Tokens and Rotation]] |
| `scope` | OPTIONAL if identical to request, else REQUIRED | [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1) | | [[04 - Scopes, Consent and Grants]] |
| `id_token` | Present when `openid` was requested | [OIDC Core §3.1.3.3](https://openid.net/specs/openid-connect-core-1_0.html#TokenResponse) | Default lifetime `1h` (`ttl.id_token`) | [[02 - ID Tokens and Their Validation]] |
| Headers | `Cache-Control: no-store` | [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1) | Sent | [[14 - Access, ID and Refresh Tokens]] |

## Client authentication at the token endpoint

| Method (`token_endpoint_auth_method`) | How | Defined in | Hydra v26.2.0 | Chapter |
|---|---|---|---|---|
| `client_secret_basic` | HTTP Basic with form-encoded id and secret; OIDC's default if none registered | [RFC 6749 §2.3.1](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1), [OIDC Core §9](https://openid.net/specs/openid-connect-core-1_0.html#ClientAuthentication) | Supported, default (`client/validator.go`) | [[02 - Roles, Clients and Client Authentication]] |
| `client_secret_post` | Secret in the form body; RFC 6749 says NOT RECOMMENDED | [RFC 6749 §2.3.1](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1) | Supported | [[02 - Roles, Clients and Client Authentication]] |
| `client_secret_jwt` | JWT signed with HMAC (a keyed hash) using the secret | [OIDC Core §9](https://openid.net/specs/openid-connect-core-1_0.html#ClientAuthentication) | **Not supported**, not advertised | [[15 - API Keys and Service Credentials]] |
| `private_key_jwt` | JWT signed with the client's private key; RECOMMENDED by [RFC 9700 §2.5](https://www.rfc-editor.org/rfc/rfc9700#section-2.5) | [OIDC Core §9](https://openid.net/specs/openid-connect-core-1_0.html#ClientAuthentication), [RFC 7523 §2.2](https://www.rfc-editor.org/rfc/rfc7523#section-2.2) | Supported; needs `jwks` or `jwks_uri`; `jti` single use; the assertion's `aud` must contain the token endpoint URL, whereas [RFC 10070](https://www.rfc-editor.org/rfc/rfc10070#section-4) (November 2026) requires the issuer identifier as the sole value | [[15 - API Keys and Service Credentials]] |
| `tls_client_auth`, `self_signed_tls_client_auth` | Mutual TLS (both sides present certificates) | [RFC 8705 §2](https://www.rfc-editor.org/rfc/rfc8705#section-2) | Not supported | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] |
| `none` | Public client, no secret | [OIDC Core §9](https://openid.net/specs/openid-connect-core-1_0.html#ClientAuthentication) | Supported | [[07 - OAuth for Native Apps and CLIs]] |

## Error codes

### Authorization endpoint (redirected back to the client)

| `error` | Meaning | Defined in |
|---|---|---|
| `invalid_request` | Missing, invalid or repeated parameter; also PKCE problems ([RFC 7636 §4.4.1](https://www.rfc-editor.org/rfc/rfc7636#section-4.4.1)) | [RFC 6749 §4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1) |
| `unauthorized_client` | Client may not use this method | same |
| `access_denied` | User or server refused | same |
| `unsupported_response_type` | Server does not support this `response_type` | same |
| `invalid_scope` | Scope unknown, invalid or malformed | same |
| `server_error` | Stands in for 500, which cannot be redirected | same |
| `temporarily_unavailable` | Stands in for 503 | same |
| `interaction_required`, `login_required`, `account_selection_required`, `consent_required` | `prompt=none` could not complete without UI | [OIDC Core §3.1.2.6](https://openid.net/specs/openid-connect-core-1_0.html#AuthError) |
| `invalid_request_uri`, `invalid_request_object`, `request_not_supported`, `request_uri_not_supported`, `registration_not_supported` | Request object problems | same |
| `invalid_target` | `resource` value rejected | [RFC 8707 §2](https://www.rfc-editor.org/rfc/rfc8707#section-2) |

**Hydra v26.2.0 extras** (fosite names in `fosite/errors.go`): `invalid_state` (state shorter than 8 characters), `insufficient_entropy` (short nonce), `unsupported_response_mode`, `request_unauthorized`, `request_forbidden`, `misconfiguration`, `token_signature_mismatch`, `scope_not_granted`, `token_claim`, `token_inactive`, `not_found`. Clients that switch on standard codes should treat unknown ones as a generic failure. Decoding them is covered in [[11 - Common Hydra Mistakes and Debugging]] and [[06 - Reading Ory Logs and Errors]].

### Token endpoint (JSON body, HTTP 400 unless noted)

| `error` | Meaning | Defined in |
|---|---|---|
| `invalid_request` | Malformed, repeated parameter, several credentials or auth mechanisms | [RFC 6749 §5.2](https://www.rfc-editor.org/rfc/rfc6749#section-5.2) |
| `invalid_client` | Client authentication failed. MUST be 401 with `WWW-Authenticate` if the client used the `Authorization` header | same |
| `invalid_grant` | Code, refresh token or assertion invalid, expired, revoked, issued to another client, or `redirect_uri` mismatch | same |
| `unauthorized_client` | Client may not use this grant type | same |
| `unsupported_grant_type` | Server does not support the grant | same |
| `invalid_scope` | Scope invalid or exceeds what was granted | same |
| `authorization_pending` | Device flow: user has not finished; keep polling | [RFC 8628 §3.5](https://www.rfc-editor.org/rfc/rfc8628#section-3.5) |
| `slow_down` | Device flow: increase the interval by 5 seconds (default interval 5 s, [§3.2](https://www.rfc-editor.org/rfc/rfc8628#section-3.2)) | same |
| `access_denied` | Device flow: user refused | same |
| `expired_token` | Device flow: `device_code` expired | same |
| `invalid_target` | Token exchange or resource indicator: audience/resource not acceptable | [RFC 8693 §2.2.2](https://www.rfc-editor.org/rfc/rfc8693#section-2.2.2), [RFC 8707 §2](https://www.rfc-editor.org/rfc/rfc8707#section-2) |
| `invalid_dpop_proof`, `use_dpop_nonce` | DPoP proof invalid; server wants a nonce | [RFC 9449 §5](https://www.rfc-editor.org/rfc/rfc9449#section-5), [§8](https://www.rfc-editor.org/rfc/rfc9449#section-8) |

### Resource server (`WWW-Authenticate: Bearer …`)

| `error` | Status | Meaning | Defined in |
|---|---|---|---|
| (none) | 401 | No credentials at all: send no error code | [RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1) |
| `invalid_request` | 400 | Malformed, or token sent more than one way | same |
| `invalid_token` | 401 | Expired, revoked, malformed or otherwise invalid | same |
| `insufficient_scope` | 403 | Valid token, not enough scope; MAY include `scope` attribute | same |
| `insufficient_user_authentication` | 401 | Login too weak or too old; challenge carries `acr_values` and/or `max_age` | [RFC 9470 §3](https://www.rfc-editor.org/rfc/rfc9470#section-3) |

Token presentation: `Authorization: Bearer` header ([RFC 6750 §2.1](https://www.rfc-editor.org/rfc/rfc6750#section-2.1)); form body ([§2.2](https://www.rfc-editor.org/rfc/rfc6750#section-2.2)); query parameter ([§2.3](https://www.rfc-editor.org/rfc/rfc6750#section-2.3)), which RFC 9700 §4.3.2 says clients MUST NOT use. More in [[10 - Calling APIs with Access Tokens]] and [[07 - Identity Errors and Status Codes]].

## Introspection and revocation

| Message | Parameters | Defined in | Ory v26.2.0 reality |
|---|---|---|---|
| Introspection request | `token` (REQUIRED), `token_type_hint` (OPTIONAL) | [RFC 7662 §2.1](https://www.rfc-editor.org/rfc/rfc7662#section-2.1) | Admin port, no built-in caller authentication; also accepts a `scope` form value and reports the token inactive if it lacks those scopes (`introspectOAuth2Token`, `oauth2/handler.go`) |
| Introspection response | `active` (REQUIRED); `scope`, `client_id`, `username`, `token_type`, `exp`, `iat`, `nbf`, `sub`, `aud`, `iss`, `jti` (OPTIONAL) | [RFC 7662 §2.2](https://www.rfc-editor.org/rfc/rfc7662#section-2.2) | Inactive tokens return only `{"active": false}` (`fosite/introspection_response_writer.go`) |
| Revocation request | `token` (REQUIRED), `token_type_hint` (OPTIONAL) | [RFC 7009 §2.1](https://www.rfc-editor.org/rfc/rfc7009#section-2.1) | Public endpoint; the client authenticates as registered (a public client sends only `client_id`) |
| Revocation response | HTTP 200 even for invalid tokens; `unsupported_token_type` error | [RFC 7009 §2.2](https://www.rfc-editor.org/rfc/rfc7009#section-2.2) | |

Details and captures: [[09 - Introspection and Revocation]], [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]].

## Device authorization response

| Member | Spec says | Defined in |
|---|---|---|
| `device_code` | REQUIRED, the device's secret | [RFC 8628 §3.2](https://www.rfc-editor.org/rfc/rfc8628#section-3.2) |
| `user_code` | REQUIRED, what the user types | same |
| `verification_uri` | REQUIRED, where the user types it | same |
| `verification_uri_complete` | OPTIONAL, URI with the code already in it (QR codes) | same |
| `expires_in` | REQUIRED, lifetime of both codes | same |
| `interval` | OPTIONAL, minimum polling seconds; default 5 | same |

## Scopes defined by OpenID Connect

| Scope | Requests | Defined in | Ory v26.2.0 reality |
|---|---|---|---|
| `openid` | Makes it an OIDC request: ID token, UserInfo | [OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest) | Without it, request objects are ignored and no ID token is issued |
| `profile` | `name`, `family_name`, `given_name`, `middle_name`, `nickname`, `preferred_username`, `profile`, `picture`, `website`, `gender`, `birthdate`, `zoneinfo`, `locale`, `updated_at` | [OIDC Core §5.4](https://openid.net/specs/openid-connect-core-1_0.html#ScopeClaims) | Hydra adds no claims itself: the consent app puts them in `session.id_token` |
| `email` | `email`, `email_verified` | same | same |
| `address` | `address` | same | same |
| `phone` | `phone_number`, `phone_number_verified` | same | same |
| `offline_access` | Refresh token for use when the user is not present; the OP MUST obtain consent | [OIDC Core §11](https://openid.net/specs/openid-connect-core-1_0.html#OfflineAccess) | `offline` works as an alias |

## Discovery metadata worth checking

| Member | Why it matters | Hydra v26.2.0 value |
|---|---|---|
| `issuer` | MUST be identical to the URL used to fetch the document ([OIDC Discovery §4.3](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfigurationValidation)) | `urls.self.issuer` |
| `code_challenge_methods_supported` | PKCE support detection ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)) | `["plain","S256"]`, although `plain` is refused |
| `token_endpoint_auth_methods_supported` | Which client authentication to use | `client_secret_post`, `client_secret_basic`, `private_key_jwt`, `none` |
| `grant_types_supported` | | `authorization_code`, `implicit`, `client_credentials`, `refresh_token`, `urn:ietf:params:oauth:grant-type:device_code` (the JWT bearer grant works but is not listed) |
| `request_object_signing_alg_values_supported` | | `none`, `RS256`, `ES256` |
| `authorization_response_iss_parameter_supported` | RFC 9207 | absent |
| `pushed_authorization_request_endpoint`, `dpop_signing_alg_values_supported` | PAR and DPoP | absent |
| `introspection_endpoint` | | absent (admin API) |
| `check_session_iframe` | Session Management | absent |
| `backchannel_logout_supported`, `frontchannel_logout_supported` (+ `_session_supported`) | | all `true` |

Source: `discoverOidcConfiguration` in `oauth2/handler.go`. The full captured document is in [[03 - Discovery, JWKS and Key Rotation]].

## Logout parameters

| Parameter or claim | Spec says | Defined in | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|
| `id_token_hint` | RECOMMENDED | [RP-Initiated Logout §2](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RPLogout) | **Required** whenever `post_logout_redirect_uri` or `state` is sent (`consent/strategy_default.go`); `client_id` alone is not enough | [[08 - Logout in Hydra]] |
| `logout_hint` | OPTIONAL | same | Not read | [[08 - Logout in Hydra]] |
| `client_id` | OPTIONAL; must match the ID token's client when both are present | same | | [[08 - Logout in Hydra]] |
| `post_logout_redirect_uri` | OPTIONAL; MUST be registered | same | Must be in the client's `post_logout_redirect_uris` | [[08 - Logout in Hydra]] |
| `state` | OPTIONAL, returned on the post-logout redirect | same | | [[08 - Logout in Hydra]] |
| `ui_locales` | OPTIONAL | same | | |
| Front-channel `iss`, `sid` | Added to `frontchannel_logout_uri` in an iframe; if one is sent both MUST be | [Front-Channel Logout §2](https://openid.net/specs/openid-connect-frontchannel-1_0.html#RPLogout) | Sent; third-party cookie blocking breaks the iframe ([§4.1](https://openid.net/specs/openid-connect-frontchannel-1_0.html#ThirdPartyContent)) | [[09 - Third-Party Cookies and Browser Privacy Changes]] |
| Back-channel `logout_token` | Form-encoded `POST` to `backchannel_logout_uri` | [Back-Channel Logout §2.5](https://openid.net/specs/openid-connect-backchannel-1_0.html#BCRequest) | Sent asynchronously; token **lacks `exp`** and has `typ: JWT` (claim checklist in [[02 - JWT Claims and Validation Checklist]]) | [[07 - Session Management and Logout in OIDC]] |
| Effect on tokens | Specs leave it to the OP | | Logout revokes no access or refresh tokens | [[08 - Logout in Hydra]] |

## Hydra v26.2.0 lifetimes (defaults)

| Setting | Default | Source |
|---|---|---|
| `ttl.access_token` | `1h` | `spec/config.json` |
| `ttl.refresh_token` | `720h`, restarts on each rotation | same; [[05 - Refresh Tokens and Rotation]] |
| `ttl.id_token` | `1h` | same |
| `ttl.auth_code` | `10m` | same |
| `ttl.login_consent_request` | `30m` | same |
| `ttl.authentication_session` | `720h`; `remember_for: 0` also gives a 720-hour cookie | same; [[03 - The Login and Consent Challenge Flow]] |

## Ory v26.2.0 deviations at a glance

| Gap | Risk | What to do | Where explained |
|---|---|---|---|
| PKCE not enforced by default | Code injection for public clients | Set `oauth2.pkce.enforced_for_public_clients: true` (or `enforced: true`) | [[04 - Authorization Code with PKCE in Hydra]] |
| `plain` advertised but refused; missing method refused | Interop failures, misleading discovery | Always send `code_challenge_method=S256` | [[03 - Discovery, JWKS and Key Rotation]] |
| No PAR, RAR, DPoP, mutual-TLS binding, RFC 9207 `iss`, RFC 8707 `resource`, RFC 8693 | Not FAPI 2.0 capable; bearer tokens only | Sender-constrain by architecture (BFF, mesh mTLS); one issuer per client to avoid mix-up | [[06 - FAPI 2.0 Overview]] |
| `select_account` prompt rejected | Clients that send it get `invalid_request` | Do not send it, or strip it in a proxy | [[03 - The Login and Consent Challenge Flow]] |
| Admin API (introspection included) unauthenticated | Anyone who reaches port 4445 controls Hydra | Network isolation, never expose 4445 | [[03 - Threat Model - OAuth Clients]] |
| Back-channel logout token lacks `exp`; logout revokes no tokens | Strict RPs reject; tokens outlive logout | Tolerate missing `exp` in the RP with a short `iat` window; revoke via admin API on logout | [[08 - Logout in Hydra]] |

**Next:** [[02 - JWT Claims and Validation Checklist]]
