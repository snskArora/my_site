#iam-ory #reference #kratos

# JWT claims and validation checklist

> [!abstract] What you will learn
> - Every JOSE header parameter and registered JWT claim, with the rule a validator must apply to each.
> - Which claims are required in each kind of JWT you will meet: ID tokens, JWT access tokens, back-channel logout tokens, client assertions and DPoP proofs.
> - Ordered validation checklists for a generic JWT, an ID token, a JWT access token and a logout token, each step tied to its specification section.
> - What Ory Hydra, Kratos and Oathkeeper v26.2.0 actually put into their JWTs and actually check, where that differs from the specifications.
> - Which attack each checklist step stops, with links to the chapters and labs that demonstrate them.

A JWT (JSON Web Token, RFC 7519) is a set of JSON claims, base64url-encoded and signed with JWS (JSON Web Signature, RFC 7515) or encrypted with JWE (JSON Web Encryption, RFC 7516). JOSE (JavaScript Object Signing and Encryption) is the name of that family. The anatomy is explained in [[11 - JWT Anatomy]], algorithms and keys in [[12 - JWT Algorithms, Keys and JWKS]], attacks in [[13 - JWT Validation and Attacks]], and the three token kinds in [[14 - Access, ID and Refresh Tokens]]. This page is the checklist you keep open while writing or reviewing a validator.

Notation: **R** required, **O** optional, **C** conditionally required (condition in the notes), **—** not used or prohibited. Ory paths are relative to the respective repository at tag `v26.2.0`.

## JOSE header parameters (JWS)

| Parameter | Meaning | Defined in | Validator rule | Why |
|---|---|---|---|---|
| `alg` | Signature algorithm | [RFC 7515 §4.1.1](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.1) | Compare with **your own allow-list**; each key is used with exactly one algorithm ([RFC 8725 §3.1](https://www.rfc-editor.org/rfc/rfc8725#section-3.1)). Reject `none` | Stops `alg: none` and RS256-to-HS256 confusion |
| `kid` | Which key signed | [RFC 7515 §4.1.4](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.4) | Only selects among keys you already trust; treat as untrusted input (no SQL or path use) ([RFC 8725 §3.10](https://www.rfc-editor.org/rfc/rfc8725#section-3.10)) | `kid` injection |
| `typ` | Media type of the whole JWT | [RFC 7515 §4.1.9](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.9) | Check it where the profile defines one (`at+jwt`, `logout+jwt`, `dpop+jwt`); explicit typing is RECOMMENDED for new uses ([RFC 8725 §3.11](https://www.rfc-editor.org/rfc/rfc8725#section-3.11)) | Token substitution between kinds |
| `cty` | Content type of the payload; `JWT` for nested JWTs | [RFC 7515 §4.1.10](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.10), [RFC 7519 §5.2](https://www.rfc-editor.org/rfc/rfc7519#section-5.2) | Expect it only for signed-then-encrypted tokens | |
| `jku`, `x5u` | URL of a key set or certificate | [RFC 7515 §4.1.2](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.2), [§4.1.5](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.5) | Never fetch a URL the token names unless it is on an allow-list; ID tokens SHOULD NOT use them ([OIDC Core §2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)) | Attacker-chosen keys, SSRF (server-side request forgery) |
| `jwk`, `x5c` | Key or certificate embedded in the token | [RFC 7515 §4.1.3](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.3), [§4.1.6](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.6) | Ignore for trust decisions. Exception: a DPoP proof is verified with its own `jwk` by design | Self-signed forgeries |
| `x5t`, `x5t#S256` | Certificate thumbprint | [RFC 7515 §4.1.7](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.7), [§4.1.8](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.8) | Key selection only | |
| `crit` | Extensions the recipient must understand | [RFC 7515 §4.1.11](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.11) | Reject if it lists anything you do not implement | |

## Registered claims

| Claim | Meaning | Defined in | Validator rule |
|---|---|---|---|
| `iss` | Issuer | [RFC 7519 §4.1.1](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.1) | Exact, case-sensitive string match against configuration ([§7.3](https://www.rfc-editor.org/rfc/rfc7519#section-7.3)); the signing key must belong to that issuer ([RFC 8725 §3.8](https://www.rfc-editor.org/rfc/rfc8725#section-3.8)) |
| `sub` | Subject | [RFC 7519 §4.1.2](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.2) | Unique only within the issuer: key users on `iss` + `sub`, never on email |
| `aud` | Intended recipients; string or array | [RFC 7519 §4.1.3](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.3) | If present and you are not in it, "the JWT MUST be rejected". If an issuer serves several recipients, `aud` MUST be present and checked ([RFC 8725 §3.9](https://www.rfc-editor.org/rfc/rfc8725#section-3.9)) |
| `exp` | Expiry | [RFC 7519 §4.1.4](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.4) | Now must be before `exp`; leeway "usually no more than a few minutes". **Require it**, do not merely check it when present |
| `nbf` | Not before | [RFC 7519 §4.1.5](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.5) | Now must be at or after `nbf`, same small leeway |
| `iat` | Issued at | [RFC 7519 §4.1.6](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.6) | Use to bound token age and nonce storage; reject far-future values |
| `jti` | Unique token ID | [RFC 7519 §4.1.7](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.7) | Store seen values for the token's lifetime where replay matters (client assertions, DPoP proofs, logout tokens) |

All times are NumericDate: seconds since 1970-01-01T00:00:00Z UTC, as a JSON number.

## Which claims each token kind needs

| Claim / header | ID token ([OIDC Core §2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)) | JWT access token ([RFC 9068 §2](https://www.rfc-editor.org/rfc/rfc9068#section-2)) | Logout token ([Back-Channel Logout §2.4](https://openid.net/specs/openid-connect-backchannel-1_0.html#LogoutToken)) | Client assertion ([RFC 7523 §3](https://www.rfc-editor.org/rfc/rfc7523#section-3)) | DPoP proof ([RFC 9449 §4.2](https://www.rfc-editor.org/rfc/rfc9449#section-4.2)) |
|---|---|---|---|---|---|
| header `typ` | not defined | R: `at+jwt` | RECOMMENDED: `logout+jwt` | SHOULD: `client-authentication+jwt` (added by [RFC 10070 §4](https://www.rfc-editor.org/rfc/rfc10070#section-4)) | R: `dpop+jwt` |
| header `alg` | R, not `none` unless registered and code flow; default `RS256` | R, MUST NOT be `none`; `RS256` must be supported | R, MUST NOT be `none` | R, signed or MACed | R, asymmetric only |
| `iss` | R, `https` URL, no query or fragment | R | R | R, the `client_id` | — |
| `sub` | R, at most 255 ASCII characters | R (the client itself for client credentials) | C: `sub` or `sid` or both | R, the `client_id` | — |
| `aud` | R, contains the `client_id`; reject untrusted extra audiences | R, the resource server | R | R, the authorization server. RFC 7523 allowed the token endpoint URL; for client authentication [RFC 10070 §4](https://www.rfc-editor.org/rfc/rfc10070#section-4) now requires the issuer identifier as the sole value and forbids the token endpoint URL | — |
| `exp` | R | R | R | R | — |
| `iat` | R | R | R | O | R |
| `jti` | O | R | R | O (single use if present) | R |
| `nbf` | O | O | O | O | — |
| `client_id` | — | R ([RFC 8693 §4.3](https://www.rfc-editor.org/rfc/rfc8693#section-4.3)) | — | — | — |
| `scope` | — | SHOULD, space-separated string ([RFC 9068 §2.2.3](https://www.rfc-editor.org/rfc/rfc9068#section-2.2.3)) | — | — | — |
| `auth_time` | C: when `max_age` was sent or it was requested as essential | O | — | — | — |
| `nonce` | C: MUST echo the request's `nonce` | — | **Prohibited** | — | C: when the server sent `DPoP-Nonce` |
| `acr`, `amr` | O | O | — | — | — |
| `azp` | O (only with extensions) | — | — | — | — |
| `at_hash` | O in the code flow ([§3.1.3.6](https://openid.net/specs/openid-connect-core-1_0.html#CodeIDToken)) | — | — | — | — |
| `sid` | O ([Front-Channel Logout §3](https://openid.net/specs/openid-connect-frontchannel-1_0.html#OPLogout)) | — | C | — | — |
| `events` | — | — | R: `{"http://schemas.openid.net/event/backchannel-logout": {}}` | — | — |
| `htm`, `htu`, `ath`, header `jwk` | — | — | — | — | R (`ath` only with an access token) |

## Validation checklists

### Any JWT ([RFC 7519 §7.2](https://www.rfc-editor.org/rfc/rfc7519#section-7.2), [RFC 8725 §3](https://www.rfc-editor.org/rfc/rfc8725#section-3))

| # | Check | Source | Stops | Chapter |
|---|---|---|---|---|
| 1 | Three dot-separated base64url segments (five for JWE); reject anything else | RFC 7519 §7.2 | Parser confusion | [[11 - JWT Anatomy]] |
| 2 | `alg` is in your allow-list for this issuer, and matches the key's algorithm | RFC 8725 §3.1 | `none`, algorithm confusion | [[13 - JWT Validation and Attacks]] |
| 3 | Key comes from configuration or the issuer's `jwks_uri`, selected by `kid`; never from `jku`/`x5u`/`jwk`/`x5c` | RFC 8725 §3.8, §3.10 | Attacker keys, SSRF | [[12 - JWT Algorithms, Keys and JWKS]] |
| 4 | Verify the signature over the segments as received, before reading claims | [RFC 7515 §5.2](https://www.rfc-editor.org/rfc/rfc7515#section-5.2) | Tampering | [[11 - JWT Anatomy]] |
| 5 | `typ` matches the expected kind, where a profile defines one | RFC 8725 §3.11, §3.12 | Cross-JWT confusion | [[13 - JWT Validation and Attacks]] |
| 6 | `iss` exact match | RFC 8725 §3.8 | Tokens from another issuer | |
| 7 | `aud` contains you | RFC 8725 §3.9 | Tokens minted for another service | [[03 - Resource Indicators and Audience]] |
| 8 | `exp` present and in the future, `nbf` passed, small leeway | RFC 7519 §4.1.4, §4.1.5 | Replay of old tokens | |
| 9 | Profile-specific claims (below) | | | |
| 10 | Revocation needs a separate mechanism: short lifetime, introspection or a deny-list | [RFC 7662](https://www.rfc-editor.org/rfc/rfc7662) | Revoked token still accepted | [[09 - Introspection and Revocation]] |

### ID token, at the relying party ([OIDC Core §3.1.3.7](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation))

1. Decrypt if encryption was registered; reject unencrypted tokens if it was.
2. `iss` exactly equals the issuer from discovery.
3. `aud` contains your `client_id`; reject if it does not, "or if it contains additional audiences not trusted by the Client".
4. If `azp` is present because of an extension, validate it as that extension says (Core: your `client_id`).
5. Validate the signature with the issuer's keys using the `alg` header; the default is `RS256`. For HMAC (`HS256` and friends) the key is your `client_secret`.
6. Now is before `exp`.
7. `iat` within your acceptable range.
8. If you sent `nonce`, it is present and identical; check for replay.
9. If you requested `acr`, check the value is appropriate.
10. If you sent `max_age` or requested `auth_time`, check `auth_time` and re-authenticate if too old.
11. Code flow: if `at_hash` is present, it matches the access token ([§3.1.3.8](https://openid.net/specs/openid-connect-core-1_0.html#CodeFlowTokenValidation)).

Never send an ID token to an API as an access token: its audience is the client, not the API. Walkthrough with nine forged variants: [[02 - ID Tokens and Their Validation]]; practice in [[Lab 06 - Decoding and Validating Tokens]].

### JWT access token, at the resource server ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4))

1. `typ` is `at+jwt` or `application/at+jwt`; reject any other value.
2. Decrypt if encryption was negotiated.
3. `iss` exactly matches the issuer from metadata.
4. `aud` contains an identifier this resource server expects for itself.
5. Signature valid with the authorization server's keys; reject `alg: none`.
6. Now is before `exp` (small leeway).
7. On any failure, answer `401` with `error="invalid_token"` ([RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)).
8. Then authorise with `scope` and any other claims ([RFC 9068 §2.2.3](https://www.rfc-editor.org/rfc/rfc9068#section-2.2.3)).

### Back-channel logout token, at the relying party ([Back-Channel Logout §2.6](https://openid.net/specs/openid-connect-backchannel-1_0.html#Validation))

1. Decrypt if ID token encryption was registered.
2. Signature and `alg` validated as for ID tokens; `none` MUST NOT be used.
3. `iss`, `aud`, `iat` and `exp` validated as for ID tokens.
4. Contains `sub`, `sid` or both.
5. `events` contains `http://schemas.openid.net/event/backchannel-logout`.
6. No `nonce` claim.
7. Optionally: `jti` not seen recently; `iss`, `sub`, `sid` match a current or recent session.
8. Any failure: respond `400 Bad Request`.

### Client assertion (`private_key_jwt`), at the authorization server ([RFC 7523 §3](https://www.rfc-editor.org/rfc/rfc7523#section-3))

`iss` and `sub` are the `client_id`; `aud` is the authorization server's issuer identifier as its sole value (RFC 10070 §4; RFC 7523 still allowed the token endpoint URL); `exp` present and in the future; `nbf` and `iat` respected if present; `jti` single use if you track it; signature valid with the client's registered keys. Background: [[02 - Roles, Clients and Client Authentication]], [[15 - API Keys and Service Credentials]].

### DPoP proof ([RFC 9449 §4.3](https://www.rfc-editor.org/rfc/rfc9449#section-4.3))

One `DPoP` header; a well-formed JWT with all required claims; `typ` is `dpop+jwt`; `alg` is asymmetric, not `none`, allowed by policy; signature verifies with the header `jwk`, which holds no private key; `htm` and `htu` match the request (ignore query and fragment); `nonce` matches if you issued one; `iat` within your window; at a resource server, `ath` equals the access token hash and the key matches the token's binding. Background: [[04 - Sender-Constrained Tokens - DPoP and mTLS]], [[Lab 19 - Sender-Constrained Tokens with DPoP]].

## Ory v26.2.0 reality

### What Ory issues

| Token | Header | Claims actually present | Deviation from spec | Evidence |
|---|---|---|---|---|
| Hydra ID token | `alg: RS256`, `kid`, `typ: JWT`; key set `hydra.openid.id-token` | `iss`, `sub` (pairwise if configured), `aud` (one-element array: the client ID), `exp`, `iat`, `jti`, `auth_time`, `rat`, `at_hash`, `sid`, `nonce` when sent, `acr`/`amr` from the login accept call, anything the consent app puts in `session.id_token` | None in claim set; Hydra signs whatever `acr`, `amr` and extra claims your apps supply, so those are only as trustworthy as your login app | [[01 - What OIDC Adds to OAuth]] (`updateSessionWithRequest`, `oauth2/handler.go`) |
| Hydra JWT access token (`strategies.access_token: jwt`) | `alg: RS256`, `kid`, **`typ: JWT`**; key set `hydra.jwt.access-token`; 4096-bit RSA keys | `iss`, `sub`, `aud` (empty unless `audience` requested), `client_id`, `exp`, `iat`, `nbf`, `jti`, **`scp`** (list), `ext` | `typ` is not `at+jwt`, so a strict RFC 9068 resource server rejects it; scopes in `scp` instead of a `scope` string unless `strategies.jwt.scope_claim` is `string` or `both`; `aud` is empty unless the client requests an `audience`, although RFC 9068 makes `aud` REQUIRED | [[11 - JWT Anatomy]] |
| Hydra back-channel logout token | `typ: JWT`, not `logout+jwt` | `iss`, `aud` (one-element array), `iat`, `jti`, `events`, `sid`; no `sub` | **No `exp`**, which §2.4 marks REQUIRED; strict libraries reject it | [[07 - Session Management and Logout in OIDC]], [[08 - Logout in Hydra]] |
| Kratos tokenized session (`GET /sessions/whoami?tokenize_as=<template>`) | `alg` from the template's JWKS key, `kid`; `typ: JWT` | `jti`, `iss` (Kratos public URL), `exp` (template `ttl`, default `1m`), `sid`, `nbf`, `iat`, `sub` (identity ID or `external_id`), plus whatever the Jsonnet claims mapper adds | No `aud` unless your mapper adds one: add it, or every service that trusts the key accepts every token | `session/tokenizer.go`, `embedx/config.schema.json` (`session.whoami.tokenizer.templates`); [[05 - Sessions, Cookies and Tokens in Kratos]] |

Because Hydra's ID tokens and JWT access tokens share `typ: JWT` and are both published in one JWKS, `aud` is the only claim that stops an ID token being accepted as an access token. [[13 - JWT Validation and Attacks]] demonstrates this with a careless policy.

### What Ory checks

| Component | Check | Default behaviour | What to configure | Evidence |
|---|---|---|---|---|
| Oathkeeper `jwt` authenticator | `alg` | Allow-list, default `["RS256"]` | `allowed_algorithms` | `pipeline/authn/authenticator_jwt.go` |
| | `iss` | **Only if `trusted_issuers` is set** | Always set `trusted_issuers` | `credentials/verifier_default.go` |
| | `aud` | **Only if `target_audience` is set**; every listed audience must be present in the token | Always set `target_audience` | same |
| | `exp` | **Optional**: a token without `exp` is accepted | Make the issuer always set `exp`; there is no Oathkeeper switch | [[13 - JWT Validation and Attacks]] |
| | `typ` | Never checked | Rely on `aud` and a dedicated key | same |
| | Scopes | Read from `scp`, `scope` or `scopes` | `required_scope`, `scope_strategy` | `credentials/verifier_default.go` |
| Hydra token endpoint, `private_key_jwt` | `aud` | Must contain the token endpoint URL (`audienceMatchesTokenURLs`, `fosite/client_authentication.go`); the issuer URL alone is rejected, the opposite of what RFC 10070 now requires | Send the token endpoint URL | [[06 - FAPI 2.0 Overview]] |
| | `iat` | Even a few seconds in the future is rejected, with an unhelpful error | Keep client clocks synchronised | same |
| | `jti` | Single use, replays rejected | | [[15 - API Keys and Service Credentials]] |
| Hydra logout endpoint, `id_token_hint` | `iss`, `sid`, `sub`, `iat` not in the future | Checked (`consent/strategy_default.go`) | | [[08 - Logout in Hydra]] |
| Hydra introspection | Opaque or JWT | Says `active: false` once revoked; a local JWT validator still accepts the token until `exp` | Short `ttl.access_token`, or introspect | [[13 - JWT Validation and Attacks]] |

## Attack to checklist map

| Attack | Stopped by | Demonstrated in |
|---|---|---|
| `alg: none` | Step 2 (algorithm allow-list) | [[13 - JWT Validation and Attacks]], [[Lab 03 - Naive JWT Validation and How It Fails]] |
| RS256 to HS256 confusion (public key used as HMAC secret) | Step 2, one algorithm per key | same |
| `kid` injection (path traversal, SQL) | Step 3, `kid` only as a lookup key | same |
| `jku` / `x5u` / embedded `jwk` | Step 3, keys from configuration only | same |
| ID token used as access token | `typ` (RFC 9068) and `aud` | [[13 - JWT Validation and Attacks]] |
| Token for service A replayed at service B | `aud` | [[03 - Resource Indicators and Audience]] |
| Stolen token replayed | Short `exp`, sender-constraining (DPoP, mutual TLS), introspection | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] |
| Logout token used as ID token | Logout tokens carry no `nonce`; `typ: logout+jwt` | [Back-Channel Logout §4.1](https://openid.net/specs/openid-connect-backchannel-1_0.html#CrossJWT) |
| Leaky storage | Not a validation problem | [[14 - Threat Model - Token Storage in Browsers and Mobile]] |

Safe inspection of real tokens (never paste production tokens into online decoders) is covered in [[02 - Inspecting and Validating Tokens Safely]].

**Next:** [[03 - Cookie and Session Settings Cheatsheet]]
