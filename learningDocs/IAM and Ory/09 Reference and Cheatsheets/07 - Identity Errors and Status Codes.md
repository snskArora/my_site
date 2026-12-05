#iam-ory #reference #kratos

# Identity errors and status codes

> [!abstract] What you will learn
> - Which layer produced an error (HTTP, OAuth 2.0, Kratos, Oathkeeper, Keto, LDAP, Active Directory) and where its code is written in the response.
> - What the HTTP status codes used in identity flows mean according to RFC 9110, and how Ory v26.2.0 uses each one.
> - The exact error strings Hydra v26.2.0 returned in this book's demos, with the cause and the fix for each.
> - Every Kratos `error.id`, the HTTP status it comes with, the anti-CSRF `reject_reason` strings, and the numbering scheme of Kratos UI message IDs with the ones you will see most.
> - The responses of Oathkeeper and Keto, the startup errors that stop Ory processes, LDAP result codes and Active Directory bind `data` codes.

This page is for lookups. How to read logs and error envelopes is explained in [[06 - Reading Ory Logs and Errors]]; the recurring root causes are in [[07 - The Usual Suspects]]. OAuth 2.0 and OpenID Connect error codes with their specification sections are in [[01 - OAuth and OIDC Parameter Cheatsheet]], SAML status codes in [[04 - SAML Cheatsheet]], LDAP commands in [[05 - LDAP Filter and Command Cheatsheet]].

Sources: RFC 9110 (HTTP semantics), RFC 6749 and RFC 6750 (OAuth 2.0 errors), RFC 4511 Appendix A (LDAP result codes); Ory v26.2.0 source (Kratos `text/id.go`, `text/message_error.go`, `x/nosurfx/nosurf.go`, `session/manager.go`; Hydra's vendored `fosite/errors.go`). "Captured" strings were copied from the demo outputs under `demos/` (each row names the folder); they were produced by Ory v26.2.0 between 2026-11-28 and 2026-11-29. Rows marked "verified" were run again for this page on 2026-11-29.

## Where the code lives

| Layer | Where you find the code | Example | Chapter |
|---|---|---|---|
| HTTP | Status line | `403 Forbidden` | [[01 - HTTP for Identity Engineers]] |
| OAuth 2.0 authorization endpoint | Query of the redirect back to the client (`error`, `error_description`, `state`), or the authorization server's own error page when the client or redirect URI cannot be trusted | `/callback?error=login_required&state=...` | [[03 - Authorization Code Flow with PKCE]] |
| OAuth 2.0 token, introspection, revocation endpoints | JSON body `{"error": ..., "error_description": ...}` | `{"error":"invalid_grant"}` | [[01 - OAuth and OIDC Parameter Cheatsheet]] |
| Protected API (bearer token) | `WWW-Authenticate: Bearer error="...", error_description="..."` | `error="insufficient_scope"` | [[10 - Calling APIs with Access Tokens]] |
| Kratos | JSON envelope `error.id` (also the `Ory-Error-Id` response header), or `?id=` on your error page, which you resolve with `GET /self-service/errors?id=` | `security_csrf_violation` | [[06 - Reading Ory Logs and Errors]] |
| Kratos forms | `ui.messages[].id` and `ui.nodes[].messages[].id` in the flow, seven-digit numbers with `type` `info` or `error` | `4000006` | [[13 - Building a Frontend for Kratos]] |
| Oathkeeper | JSON envelope `{"error":{"code","status","message"}}`, a redirect, or `WWW-Authenticate`, depending on `errors.handlers` | `Access credentials are invalid` | [[02 - Oathkeeper Rules]] |
| Keto | HTTP status of `/relation-tuples/check` (200 or 403), or `allowed` in the `/openapi` variant | `{"allowed": false}` | [[08 - Keto APIs, Deployment and Testing]] |
| LDAP | `resultCode` in every response; `diagnosticMessage` text; `matchedDN` | `49 invalidCredentials` | [[03 - LDAP Operations and Search Filters]] |
| Active Directory | `data <hex>` inside the diagnostic message of a failed bind | `data 52e` | [[06 - Active Directory for IAM Engineers]] |
| SAML | `samlp:Status/StatusCode` | `urn:oasis:names:tc:SAML:2.0:status:Requester` | [[04 - SAML Cheatsheet]] |

## HTTP status codes in identity flows

| Status | RFC 9110 meaning | How identity systems use it | Chapter |
|---|---|---|---|
| 302 Found | [§15.4.3](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.3): temporary redirect; a user agent "MAY change the request method from POST to GET" | Hydra sends the browser to your login and consent apps with 302 | [[01 - HTTP for Identity Engineers]] |
| 303 See Other | [§15.4.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.4): redirect for "the output of a POST action" | Kratos browser redirects, including the start of a browser flow to your UI (captured in `04-ory/01-03-self-service-flows`) and redirects after form posts; fosite's authorization response | [[01 - HTTP for Identity Engineers]] |
| 307 / 308 | [§15.4.8](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.8), [§15.4.9](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.9): method and body preserved | Must not carry credentials to the next hop: RFC 9700 §4.12 forbids 307 for redirects after a credential form | [[01 - HTTP for Identity Engineers]] |
| 400 Bad Request | [§15.5.1](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.1) | Most OAuth token-endpoint errors; Kratos form validation errors (the flow comes back with `ui.messages`) | [[11 - Common Hydra Mistakes and Debugging]] |
| 401 Unauthorized | [§15.5.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2): "lacks valid authentication credentials"; the server "MUST send a WWW-Authenticate header field" | `invalid_client` at the token endpoint; `invalid_token` at an API; Kratos `/sessions/whoami` without a valid session (no `error.id`), `session_inactive` on endpoints that require a session such as the settings flow; Oathkeeper "Access credentials are invalid" | [[10 - Calling APIs with Access Tokens]] |
| 403 Forbidden | [§15.5.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4): understood, refuses; "The client SHOULD NOT automatically repeat the request with the same credentials" | `insufficient_scope`; Kratos CSRF, AAL and privileged-session errors; Keto check denied; Oathkeeper authorizer denied | [[02 - Authentication, Authorization and Auditing]] |
| 404 Not Found | [§15.5.5](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.5); a server MAY use it to hide a forbidden resource | Request sent to the wrong Ory port; unknown login challenge; Oathkeeper "Requested url does not match any rules" | [[11 - Common Hydra Mistakes and Debugging]] |
| 410 Gone | [§15.5.11](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.11) | Kratos `self_service_flow_expired` and `self_service_flow_replaced` | [[03 - Self-Service Flows Explained]] |
| 422 Unprocessable Content | [§15.5.21](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.21) | Kratos `browser_location_change_required` with `redirect_browser_to` (JavaScript clients must navigate there) | [[03 - Self-Service Flows Explained]] |
| 500 / 503 | [§15.6.1](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.1), [§15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4) | `server_error`, `temporarily_unavailable`; Hydra JWKS 500 when `secrets.system` differs between replicas | [[10 - Hydra Configuration, Database and Deployment]] |
| 502 Bad Gateway | [§15.6.3](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.3) | Not produced by Hydra v26.2.0 in practice: its 502 "can not serve request over insecure http" check runs only behind its own TLS listener, which refuses plain HTTP with Go's 400 first; a 502 in front of Ory usually comes from the proxy (upstream down or refusing) | [[08 - Session Loss After Deployment and Other Production Surprises]] |

## Hydra: captured errors and their fixes

All rows are Hydra v26.2.0. The authorization endpoint shows its own error page (not the client) when it cannot trust the client or redirect URI; set `urls.error` or users see "You are seeing this page because configuration key urls.error is not set" (captured in `demos/07-ops/03-redirect-chains/`).

| Symptom | Where | Status | `error`: captured description | Fix | Demo / chapter |
|---|---|---|---|---|---|
| Redirect URI not registered (trailing slash added) | Hydra error page | | `invalid_request`: "The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls." | Register the exact string | `04-ory/02-11-mistakes`; [[11 - Common Hydra Mistakes and Debugging]] |
| Unknown `client_id` | Hydra error page | | `invalid_client`: "The requested OAuth 2.0 Client does not exist." | Check the client ID and the Hydra instance | same |
| Scope not allowed for the client | Redirect | | `invalid_scope`: "The OAuth 2.0 Client is not allowed to request scope 'admin'." | Add the scope to the client, or stop requesting it | same; [[04 - Scopes, Consent and Grants]] |
| `state` shorter than 8 characters | Redirect | | `invalid_state`: "The state is missing or does not have enough characters and is therefore considered too weak. Request parameter 'state' must be at least be 8 characters long to ensure sufficient entropy." | Random `state` of at least 8 characters | same |
| `code_challenge_method=plain` | Redirect | | `invalid_request`: "Clients must use code_challenge_method=S256, plain is not allowed." | Always send `S256` (discovery lists `plain` anyway) | same; [[04 - Authorization Code with PKCE in Hydra]] |
| Audience not allowed | Redirect | | `invalid_request`: "Requested audience 'https://billing.example.com' has not been whitelisted by the OAuth 2.0 Client." | Add it to the client's `audience` | same; [[03 - Resource Indicators and Audience]] |
| `prompt=none`, no Hydra session | Redirect | | `login_required`: "Prompt 'none' was requested, but no existing login session was found." | Fall back to an interactive request | same; [[03 - The Login and Consent Challenge Flow]] |
| `prompt=none`, no remembered consent | Redirect | | `consent_required`: "Prompt 'none' was requested, but no previous consent was found." | Interactive request, or `remember: true` on consent | `03-protocols/02-04-scopes-consent`; [[04 - Scopes, Consent and Grants]] |
| `response_type=token` for a code-only client | Redirect | | `unsupported_response_type`: "The client is not allowed to request response_type 'token'." | Use the code flow | `04-ory/02-11-mistakes` |
| Login or consent rejected by your app | Redirect | | `access_denied` | Expected when the user refuses | `04-ory/02-03-login-consent`; [[03 - The Login and Consent Challenge Flow]] |
| `redirect_to` followed in another browser (no login CSRF cookie) | Redirect | | `request_forbidden`: "The request is not allowed. No CSRF value available in the session cookie." | Keep the whole flow in one browser; check cookie `SameSite` and domain | `04-ory/02-11-mistakes`; [[03 - Cookies in Depth]] |
| Made-up login challenge accepted by your app | Admin API | 404 | `Not Found`: "Unable to locate the requested resource" | Pass the challenge from the query unchanged | `04-ory/02-11-mistakes` |
| Login accepted without `subject` | Admin API | 400 | `invalid_request`: "Field 'subject' must not be empty." | Always set `subject` | same |
| Secret in POST body, client registered for Basic | Token | 401 | `invalid_client`: "The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. ..." | Match `token_endpoint_auth_method` | same; [[02 - Roles, Clients and Client Authentication]] |
| Wrong client secret | Token | 401 | `invalid_client`: "Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method)." | The log's `error.debug` says "passwords do not match" | same; [[06 - Reading Ory Logs and Errors]] |
| `redirect_uri` differs between authorize and token | Token | 400 | `invalid_grant`: "The 'redirect_uri' from this request does not match the one from the authorize request." | Send the identical value | same |
| Wrong `code_verifier` | Token | 400 | `invalid_grant`: "The PKCE code challenge did not match the code verifier." | Keep the verifier with the flow's `state` | same |
| Code redeemed twice | Token | 400 | `invalid_grant`: "The authorization code has already been used." (the first access token becomes `active=false`) | Redeem once; treat as an attack signal | same; [[12 - OAuth Attacks and the Security BCP]] |
| Refresh token reused after rotation | Token | 400 | `invalid_grant` (the whole token family is revoked) | Store the new refresh token atomically | `02-web-security/14-tokens`; [[05 - Refresh Tokens and Rotation]] |
| `client_credentials` for a public client | Token | 400 | `invalid_grant`: "The OAuth 2.0 Client is marked as public and is thus not allowed to use authorization grant 'client_credentials'." | Confidential client | `04-ory/02-11-mistakes`; [[06 - Client Credentials]] |
| JWT assertion replayed | Token | 400 | `jti_known`: "The jti was already used." | New `jti` per assertion | `04-ory/02-05-grants`; [[05 - Client Credentials, Refresh Tokens and Other Grants]] |
| Device flow polled before approval | Token | 400 | `authorization_pending`: "The authorization request is still pending as the end user hasn't yet completed the user-interaction steps." | Keep polling at `interval` | `03-protocols/02-07-device-flow`; [[07 - Device Authorization Flow]] |
| Request object signed with the wrong key | Redirect | | `invalid_request_object`: "Unable to verify the request object's signature." | Register the client's `jwks` | `03-protocols/04-02-par-jar-rar`; [[02 - PAR, JAR and RAR]] |
| `request_uri` not pre-registered | Redirect | | `invalid_request_uri`: "Request URI '...' is not whitelisted by the OAuth 2.0 Client." | Register it in `request_uris` | same |
| ID token (or revoked token) sent to `/userinfo` | UserInfo | 401 | `WWW-Authenticate: Bearer error="request_unauthorized", error_description="The request could not be authorized. Check that you provided valid credentials in the right format."` | Send a live access token | `03-protocols/03-04-userinfo-claims`; [[04 - UserInfo, Claims and Scopes]] |
| Introspection sent to the public port | Public | 404 | (no body) | Use the admin port, `/admin/oauth2/introspect` | `04-ory/02-11-mistakes`; [[09 - Introspection and Revocation]] |
| Discovery requested on the admin port | Admin | 404 | | Discovery lives on the public port | same |
| Client created with a 5-character secret | Admin API | 400 | `invalid_client_metadata`: "Field client_secret must contain a secret that is at least 6 characters long." | Let Hydra generate the secret | same |
| Redirect URI with a fragment | Admin API | 400 | `invalid_redirect_uri`: "Redirect URIs must not contain fragments (#)." | Remove `#...` | same |
| Replica with a different `secrets.system` | Introspection / JWKS | 200 / 500 | Its tokens `active=false` elsewhere; its JWKS HTTP 500 | One shared secret list | `04-ory/02-10-config-deploy`; [[10 - Hydra Configuration, Database and Deployment]] |

### fosite error names and HTTP status

The HTTP status Hydra attaches to each error (`fosite/errors.go`). Meanings and specification sections are in [[01 - OAuth and OIDC Parameter Cheatsheet]].

| Status | `error` values |
|---|---|
| 400 | `invalid_request`, `unauthorized_client`, `unsupported_response_type`, `unsupported_response_mode`, `invalid_scope`, `unsupported_grant_type`, `invalid_grant`, `invalid_state`, `insufficient_entropy`, `login_required`, `interaction_required`, `consent_required`, `request_not_supported`, `request_uri_not_supported`, `registration_not_supported`, `invalid_request_uri`, `invalid_request_object`, `jti_known`, `authorization_pending`, `slow_down`, `expired_token`, `token_signature_mismatch`, `invalid_token` (format) |
| 401 | `invalid_client`, `request_unauthorized`, `invalid_token` (expired), `token_claim`, `token_inactive` |
| 403 | `access_denied`, `request_forbidden`, `scope_not_granted` |
| 404 | `not_found` |
| 409 | `error` (serialization failure: a concurrent request competed for the same row) |
| 500 / 503 | `server_error`, `misconfiguration` / `temporarily_unavailable` |

## Resource server errors (your API)

Captured from the book's own Go API validating Hydra v26.2.0 tokens (`demos/03-protocols/02-10-calling-apis/`), following [RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1).

| Case | Status | `WWW-Authenticate` captured | Chapter |
|---|---|---|---|
| Token for another audience | 401 | `Bearer realm="reports-api", error="invalid_token", error_description="token audience does not include https://api.example.com"` | [[10 - Calling APIs with Access Tokens]] |
| JWT with a modified claim | 401 | `Bearer realm="reports-api", error="invalid_token", error_description="bad signature"` | same |
| Valid token, missing scope | 403 | `Bearer realm="reports-api", error="insufficient_scope", error_description="requires reports:write", scope="reports:write"` | same |
| DPoP proof replayed (toy server, Hydra has no DPoP) | 401 | `DPoP error="invalid_dpop_proof", algs="ES256"` | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] |

## Kratos `error.id` values

Every value from `text/message_error.go`, with the status the source attaches.

| `error.id` | Status | Meaning | Typical cause | Captured in / chapter |
|---|---|---|---|---|
| `session_inactive` | 401 | No valid session in the request (`session/manager.go`), on endpoints that require one, such as starting or submitting a settings flow (`selfservice/flow/settings/handler.go`). `GET /sessions/whoami` does not use this ID: it answers 401 with no `error.id` and the reason "No valid session credentials found in the request." (`ErrNoSessionFound`, `session/error.go`; captured in `07-ops/06-ory-logs`) | No cookie or token, expired or revoked session | [[05 - Sessions, Cookies and Tokens in Kratos]], [[06 - Reading Ory Logs and Errors]] |
| `session_aal2_required` | 403 | Session exists but does not meet the required assurance level; `redirect_browser_to` points to `?aal=aal2` | `session.whoami.required_aal: highest_available` and a second factor is set up | `04-ory/01-08-mfa-passkeys`; [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `session_aal1_required` | 401 | AAL2 login requested without any session | Starting a login with `aal=aal2` before the first factor | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `session_aal_already_fulfilled` | 401 | The session already has the requested AAL | Repeated `aal=aal2` login | same |
| `session_refresh_required` | 403 | Settings change needs a recent login (`privileged_session_max_age`, default 1h) | Changing password or 2FA on an older session | `04-ory/01-08-mfa-passkeys`, `03-protocols/01-05-reauth-step-up`; [[05 - Session Lifetimes, Reauthentication and Step-Up]] |
| `session_already_available` | 400 | Login, registration or recovery started while logged in (API or JSON request) | Missing `refresh=true` or logout first | `04-ory/01-03-self-service-flows`; [[03 - Self-Service Flows Explained]] |
| `session_verified_address_required` | 400 (403 for JSON requests, `selfservice/hook/require_verified_address.go`) | Login blocked until the address is verified; the response carries a `continue_with` to a new verification flow | `require_verified_address` hook after login | [[06 - Recovery and Verification]] |
| `security_csrf_violation` | 403 | Anti-CSRF cookie and token missing or mismatched; see `reject_reason` below | Cookie domain, proxy dropping cookies, server-side UI not forwarding cookies | `07-ops/01-devtools`, `07-ops/08-session-loss`, `04-ory/01-13-frontend`; [[06 - CSRF]], [[07 - The Usual Suspects]] |
| `security_identity_mismatch` | 403 | Flow initiated by a different identity than the one submitting | Settings flow reused across accounts | [[03 - Self-Service Flows Explained]] |
| `self_service_flow_expired` | 410 | Flow older than its `lifespan` (default 1h); response includes `use_flow_id` | Slow user, old tab | `07-ops/06-ory-logs`, `04-ory/01-03-self-service-flows`; [[03 - Self-Service Flows Explained]] |
| `self_service_flow_replaced` | 410 | A newer flow replaced this one | Two tabs | same |
| `self_service_flow_disabled` | 400 | "Registration is not allowed because it was disabled." | `selfservice.flows.registration.enabled: false` | `04-ory/01-11-config`; [[11 - Kratos Configuration Walkthrough]] |
| `self_service_flow_return_to_forbidden` | 400 | "Requested return_to URL ... is not allowed." | `return_to` not prefixed by an `allowed_return_urls` entry | `07-ops/06-ory-logs`; [[08 - Open Redirects, Fixation, Hijacking and Replay]] |
| `browser_location_change_required` | 422 | A JavaScript or JSON client must navigate the browser to `redirect_browser_to` | Social sign-in, recovery link and other browser hops | `04-ory/01-07-social-sign-in`, `04-ory/01-06-recovery-verification`; [[07 - Social Sign-In and Account Linking]] |

### Kratos anti-CSRF `reject_reason`

From `x/nosurfx/nosurf.go`, in `error.details.reject_reason` of a `security_csrf_violation` (and in Kratos's log, together with the received cookies, see [[06 - CSRF]]).

| `reject_reason` (exact) | Means | Usual fix | Chapter |
|---|---|---|---|
| "The HTTP Cookie Header is empty or not set." | The request carried no cookies at all | Server-side UI must forward the browser's `Cookie` header; JavaScript needs `credentials: 'include'`; cookie domain must cover the host | [[07 - The Usual Suspects]] |
| "The HTTP Cookie Header was set but did not include the anti-CSRF cookie." | Cookies arrived, but not `csrf_token_<hash>` | Mixed hostnames (`localhost` vs `127.0.0.1`), cookie domain, or a different public URL | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| "The HTTP Cookie Header was set and a CSRF token was sent but they do not match. ..." | Token from another flow or browser | Render the `csrf_token` node of this flow | [[13 - Building a Frontend for Kratos]] |
| "The anti-CSRF cookie was found but the CSRF token was not included in the HTTP request body (csrf_token) nor in the HTTP Header (X-CSRF-Token)." (sent as `hint`) | Form posted without the hidden field | Include every hidden node | [[13 - Building a Frontend for Kratos]] |

### Kratos UI message IDs

Seven-digit IDs from `text/id.go`. The first digit is the type (1 info, 4 validation error, 5 system error); the next two digits are the area.

| Range | Area | Range | Area |
|---|---|---|---|
| 101xxxx | Login (info) | 401xxxx | Login and strategy errors |
| 102xxxx | Logout | 404xxxx | Registration errors |
| 103xxxx | MFA | 405xxxx | Settings errors |
| 104xxxx | Registration (info) | 406xxxx | Recovery errors |
| 105xxxx | Settings (info) | 407xxxx | Verification errors |
| 106xxxx | Recovery (info) | 400xxxx | Field and credential validation |
| 107xxxx | Node labels | 500xxxx | System errors |
| 108xxxx | Verification (info) | | |

| ID | Name in source | Text (captured where marked, else from source) | Chapter |
|---|---|---|---|
| 1010003 | `InfoSelfServiceLoginReAuth` | "Please confirm this action by verifying that it is you." | [[05 - Session Lifetimes, Reauthentication and Step-Up]] |
| 1010004 | `InfoSelfServiceLoginMFA` | "Please complete the second authentication challenge." | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| 1010014 | `InfoSelfServiceLoginCodeSent` | "A code was sent to the address you provided. ..." | [[04 - Registration and Login]] |
| 1010016 | `InfoSelfServiceLoginLink` | Captured: "You tried to sign in with "asha@example.com", but that email is already used by another account. Sign in to your account with one of the options below ..." (`08-threat-models/09-oidc-federation`) | [[07 - Social Sign-In and Account Linking]] |
| 1040009 | `InfoSelfServiceRegistrationChooseCredentials` | "Please choose a credential to authenticate yourself with." (captured, `04-ory/01-04-registration-login`) | [[04 - Registration and Login]] |
| 1050001 | `InfoSelfServiceSettingsUpdateSuccess` | Captured: "Your changes have been saved!" (`04-ory/01-08-mfa-passkeys`) | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| 1060001 | `InfoSelfServiceRecoverySuccessful` | Captured: "You successfully recovered your account. Please change your password or set up an alternative login method (e.g. social sign in) within the next 60.00 minutes." | [[06 - Recovery and Verification]] |
| 1060002 / 1060003 | `InfoSelfServiceRecoveryEmailSent` / `...WithCodeSent` | Captured: "An email containing a recovery link / code has been sent to the email address you provided. ..." (sent whether or not the address exists) | [[06 - Recovery and Verification]] |
| 1080002 | `InfoSelfServiceVerificationSuccessful` | Captured: "You successfully verified your email address." | [[06 - Recovery and Verification]] |
| 4000001 | `ErrorValidationGeneric` | Carries arbitrary text. Captured: "oidc: id token issued by a different provider, expected ... got "https://evil.example"" and "The HTTP Request Header included the "Origin" key, indicating that this req[uest was made by a browser] ..." for an API flow called from a browser | [[09 - Threat Model - OIDC Federation]], [[03 - Self-Service Flows Explained]] |
| 4000002 | `ErrorValidationRequired` | "Property %s is missing." | [[02 - Identity Schemas and Traits]] |
| 4000006 | `ErrorValidationInvalidCredentials` | "The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number." Same text for unknown user and wrong password | [[04 - Registration and Login]], [[01 - Threat Model - Password Authentication]] |
| 4000007 | `ErrorValidationDuplicateCredentials` | Captured: "An account with the same identifier (email, phone, username, ...) exists already." (an enumeration signal at registration) | [[01 - Threat Model - Password Authentication]] |
| 4000008 | `ErrorValidationTOTPVerifierWrong` | Captured: "The provided authentication code is invalid, please try again." | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| 4000010 | `ErrorValidationAddressNotVerified` | "Account not active yet. Did you forget to verify your email address?" | [[06 - Recovery and Verification]] |
| 4000012 | `ErrorValidationLookupAlreadyUsed` | Captured: "This backup recovery code has already been used." | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| 4000016 | `ErrorValidationLookupInvalid` | "The backup recovery code is not valid." | same |
| 4000031 | `ErrorValidationPasswordIdentifierTooSimilar` | "The password can not be used because it is too similar to the identifier." | [[05 - Passwords Done Right]] |
| 4000032 | `ErrorValidationPasswordMinLength` | Captured: "The password must be at least 8 characters long, but got 7." (counts bytes) | [[01 - Threat Model - Password Authentication]] |
| 4000033 | `ErrorValidationPasswordMaxLength` | "The password must be at most %d characters long, but got %d." | [[05 - Passwords Done Right]] |
| 4000034 | `ErrorValidationPasswordTooManyBreaches` | Captured: "The password has been found in data breaches and must no longer be used." | [[01 - Threat Model - Password Authentication]] |
| 4000039 | `ErrorValidationPasswordNewSameAsOld` | "The new password must be different from the old password." | [[05 - Passwords Done Right]] |
| 4010001 | `ErrorValidationLoginFlowExpired` | "The login flow expired %.2f minutes ago, please try again." (also 4040001 registration, 4050001 settings, 4060005 recovery, 4070005 verification) | [[03 - Self-Service Flows Explained]] |
| 4010002 | `ErrorValidationLoginNoStrategyFound` | "Could not find a strategy to log you in with. Did you fill out the form correctly?" | [[13 - Building a Frontend for Kratos]] |
| 4010008 | `ErrorValidationLoginCodeInvalidOrAlreadyUsed` | "The login code is invalid or has already been used. Please try again." | [[04 - Registration and Login]] |
| 4060004 | `ErrorValidationRecoveryTokenInvalidOrAlreadyUsed` | Captured: "The recovery token is invalid or has already been used. Please retry the flow." | [[06 - Recovery and Verification]] |
| 4060006 | `ErrorValidationRecoveryCodeInvalidOrAlreadyUsed` | Captured: "The recovery code is invalid or has already been used. Please try again." | same |
| 4070006 | `ErrorValidationVerificationCodeInvalidOrAlreadyUsed` | "The verification code is invalid or has already been used. Please try again." | same |
| 5000002 | `ErrorSystemNoAuthenticationMethodsAvailable` | "No authentication methods are available. Please contact the system administrator." | [[11 - Kratos Configuration Walkthrough]] |
| (your choice) | Webhook response | A web hook that rejects a flow returns its own message IDs and texts; the demo used 4000100 "Sign-ups from this domain are not allowed." | [[09 - Hooks, Webhooks and Customization]] |

Translate and style messages by ID, never by text: texts contain formatted values and change between releases.

## Oathkeeper and Keto responses

| Component | Status | Captured message | Cause | Demo / chapter |
|---|---|---|---|---|
| Oathkeeper | 401 | `Access credentials are invalid` | No authenticator in the rule accepted the request (also logged as "No authentication handler was responsible for handling the authentication request") | `04-ory/04-02-rules`, `07-ops/06-ory-logs`; [[02 - Oathkeeper Rules]] |
| Oathkeeper | 403 | `Access credentials are not sufficient to access this resource` | Authorizer denied | `04-ory/04-02-rules`; [[02 - Oathkeeper Rules]] |
| Oathkeeper | 404 | `Requested url does not match any rules` | No rule matched the URL Oathkeeper rebuilt (compare `http_url` in the log) | `07-ops/06-ory-logs`; [[06 - Reading Ory Logs and Errors]] |
| Oathkeeper | 401 | `The request could not be authorized` | Captured behind Envoy external authorization | `04-ory/04-04-envoy-ext-authz`; [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |
| Keto (through a gateway) | 403 | `The requested action was forbidden` | Check denied | `05-patterns/08-gateway-authz`; [[08 - API Gateway Authorization]] |
| Keto | 200 / 403 | `/relation-tuples/check` mirrors the decision in the status; `/check/openapi` is always 200 | Gateways must use the first | [[09 - Integrating Keto into Apps and Gateways]] |

## Startup and configuration errors

| Message (start) | Component | Cause | Fix | Evidence |
|---|---|---|---|---|
| `log.level: warn ^-- value must be one of "trace", "debug", "info", "warning", ...` then "Unable to instantiate configuration." | Kratos | `warn` (from the file or `LOG_LEVEL`) | Use `warning` (verified) | [[06 - Ory CLI, API and Config Cheatsheet]] |
| `log.level: warning ^-- value must be one of "panic", "fatal", "error", "warn", ...` | Hydra, Keto, Oathkeeper | `warning` | Use `warn` (verified for all three; Oathkeeper exits with "Failed to initialize configuration") | [[06 - Ory CLI, API and Config Cheatsheet]] |
| ``Scheme from configuration key `urls.self.issuer` must be `https` when `dev` is `false` `` | Hydra | `http` issuer without `--dev` | Public HTTPS issuer | `04-ory/02-10-config-deploy`; [[10 - Hydra Configuration, Database and Deployment]] |
| "HTTPS is disabled. Please ensure that your proxy is configured to provide HTTPS, and that it redirects HTTP to HTTPS." (warning) | Hydra | Hydra's own TLS off | Expected behind a TLS-terminating proxy | [[06 - Reading Ory Logs and Errors]] |
| "The config has no version specified." (warning) | Kratos | No `version` key in the configuration | Add the `version` key | Verified 2026-11-29 |
| `Command "sql" is deprecated, Please use ...` | Kratos, Hydra CLI | `migrate sql` without `up` | `migrate sql up` | [[06 - Ory CLI, API and Config Cheatsheet]] |

## LDAP result codes

From [RFC 4511 Appendix A](https://www.rfc-editor.org/rfc/rfc4511#appendix-A). OpenLDAP's command-line tools exit with the same number ([[05 - LDAP Filter and Command Cheatsheet]]). Servers may substitute codes to avoid disclosure, for example `noSuchObject` for `insufficientAccessRights` or `invalidCredentials` for `insufficientAccessRights`.

| Code | Name | What it usually means for an identity integration | Chapter |
|---|---|---|---|
| 0 | `success` | | |
| 1 / 2 | `operationsError` / `protocolError` | Client bug; `protocolError` is also what slapd answers to StartTLS when TLS is not configured (verified: "unsupported extended operation") | [[04 - Binds, LDAPS and StartTLS]] |
| 3 / 4 | `timeLimitExceeded` / `sizeLimitExceeded` | Partial result: page, never treat as complete | [[03 - LDAP Operations and Search Filters]] |
| 5 / 6 | `compareFalse` / `compareTrue` | Answers, not errors | same |
| 7 / 8 | `authMethodNotSupported` / `strongerAuthRequired` | Server wants SASL or signing; AD LDAP signing policy | [[04 - Binds, LDAPS and StartTLS]] |
| 10 | `referral` | Object held elsewhere; do not chase blindly | [[03 - LDAP Operations and Search Filters]] |
| 11 | `adminLimitExceeded` | Server-side limit | same |
| 12 | `unavailableCriticalExtension` | A control marked critical is unsupported | [[05 - LDAP Filter and Command Cheatsheet]] |
| 13 | `confidentialityRequired` | Bind or update without TLS where TLS is required (OpenLDAP `olcSecurity`) | [[04 - Binds, LDAPS and StartTLS]] |
| 16 / 20 | `noSuchAttribute` / `attributeOrValueExists` | Modify removed a missing value / added an existing one; makes sync jobs non-idempotent | [[03 - LDAP Operations and Search Filters]] |
| 17 / 18 / 21 | `undefinedAttributeType` / `inappropriateMatching` / `invalidAttributeSyntax` | Schema mismatch in a write (in a filter these are silent Undefined instead) | same |
| 19 | `constraintViolation` | Single-valued attribute, password policy | [[08 - LDAP Injection and Directory Security]] |
| 32 | `noSuchObject` | Base DN missing **or invisible to you**; read `matchedDN` | [[05 - Debugging LDAP Binds and Searches]] |
| 34 | `invalidDNSyntax` | Unescaped DN built from input | [[08 - LDAP Injection and Directory Security]] |
| 48 | `inappropriateAuthentication` | Wrong kind of authentication for this server; RFC 4513 §5.2.3 requires it when a SASL EXTERNAL bind has no TLS client certificate or other lower-layer credentials | [[04 - Binds, LDAPS and StartTLS]] |
| 49 | `invalidCredentials` | Wrong password, unknown DN, or locked/expired account on some servers (AD adds a `data` code) | [[05 - Debugging LDAP Binds and Searches]] |
| 50 | `insufficientAccessRights` | ACL denied | same |
| 51 / 52 | `busy` / `unavailable` | Retry with backoff; check replicas | |
| 53 | `unwillingToPerform` | Policy refusal, e.g. "unauthenticated bind (DN with no password) disallowed" (verified, OpenLDAP 2.6.10) | [[04 - Binds, LDAPS and StartTLS]] |
| 54 | `loopDetect` | Referral or alias loop | [[03 - LDAP Operations and Search Filters]] |
| 64 / 65 / 67 / 69 | `namingViolation` / `objectClassViolation` / `notAllowedOnRDN` / `objectClassModsProhibited` | Entry would break the schema | [[02 - The LDAP Data Model]] |
| 66 | `notAllowedOnNonLeaf` | Delete or rename of an entry with children | [[03 - LDAP Operations and Search Filters]] |
| 68 | `entryAlreadyExists` | Add of an existing DN; handle as "already provisioned" | same |
| 71 | `affectsMultipleDSAs` | Rename across servers | |
| 80 | `other` | Anything else | |

### Active Directory bind `data` codes

A failed AD bind returns 49 with a message such as `80090308: LdapErr: DSID-..., comment: AcceptSecurityContext error, data 52e`. Log the code for operators; show users one generic message ([[06 - Active Directory for IAM Engineers]], Microsoft system error codes [1300-1699](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1300-1699-) and [1700-3999](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1700-3999-)).

| `data` | Windows error | Meaning |
|---|---|---|
| `52e` | `ERROR_LOGON_FAILURE` (1326) | Unknown user or wrong password |
| `52f` | `ERROR_ACCOUNT_RESTRICTION` (1327) | Account restriction, such as logon hours |
| `532` | `ERROR_PASSWORD_EXPIRED` (1330) | Password expired |
| `533` | `ERROR_ACCOUNT_DISABLED` (1331) | Account disabled |
| `701` | `ERROR_ACCOUNT_EXPIRED` (1793) | Account expired |
| `773` | `ERROR_PASSWORD_MUST_CHANGE` (1907) | Must change password at next logon |
| `775` | `ERROR_ACCOUNT_LOCKED_OUT` (1909) | Locked out |

**Next:** [[08 - Specification and RFC Index]]
