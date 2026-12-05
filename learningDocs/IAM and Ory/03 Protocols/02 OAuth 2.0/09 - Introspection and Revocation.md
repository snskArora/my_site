#iam-ory #protocols #hydra

# Introspection and revocation

> [!abstract] What you will learn
> - How a resource server asks the authorization server "is this token live, and what does it allow?" with token introspection (RFC 7662), and what the answer contains.
> - How a client tells the authorization server "I no longer need this token" with token revocation (RFC 7009), and what else dies with it.
> - Why the introspection endpoint must be protected, why its answer must not be cached past `exp`, and why an inactive answer says nothing more than `"active": false`.
> - Exactly what Ory Hydra v26.2.0 does: where the two endpoints live, which tokens a revocation takes down, how the admin API revokes everything a user granted, and two places where it departs from the RFCs.
> - Why revocation reaches resource servers that introspect, and does not reach resource servers that validate JWTs locally, shown side by side.
> - How to choose between introspection, local JWT validation and a hybrid.

## The problem

An access token arrives at `api.example.com`. If it is a JWT, the API can check the signature, issuer, audience and expiry by itself ([[13 - JWT Validation and Attacks]]). If it is opaque, like Hydra's default `ory_at_…` tokens, the API cannot read anything from it. Either way, the API cannot know by itself whether the token was **revoked** five minutes ago because Asha logged out, an administrator disabled her, or the token leaked.

The authorization server knows. Two small RFCs connect the parties to that knowledge:

- **Token introspection** (RFC 7662, October 2015) lets a protected resource "query an OAuth 2.0 authorization server to determine the active state of an OAuth 2.0 token and to determine meta-information about this token" ([RFC 7662 abstract](https://www.rfc-editor.org/rfc/rfc7662)).
- **Token revocation** (RFC 7009, August 2013) lets a client say a token is no longer needed. "A revocation request will invalidate the actual token and, if applicable, other tokens based on the same authorization grant and the authorization grant itself" ([RFC 7009 §1](https://www.rfc-editor.org/rfc/rfc7009#section-1)).

[[10 - Tokens vs Sessions]] showed the consequence in a toy: revocation is instant for anything that asks the server, and invisible to anything that does not. This chapter is the protocol and the real implementation.

## Actors and what each trusts

| Actor | Calls | Trusts |
|---|---|---|
| Client (`app-web`) | Revocation endpoint, with its client credentials | That a 200 means the token is gone |
| Resource server (`api.example.com`) | Introspection endpoint, with its own credentials | The introspection answer, for as long as it caches it |
| Authorization server (Hydra) | Its token store | Itself; it must perform "all applicable checks against a token's state" ([RFC 7662 §4](https://www.rfc-editor.org/rfc/rfc7662#section-4)) |
| Administrator (Ravi) | Admin API to revoke consents | That revocation propagates to every resource server, which is true only for those that introspect |

```mermaid
sequenceDiagram
    autonumber
    participant C as "app-web (client)"
    participant AS as "auth.example.com"
    participant RS as "api.example.com"
    C->>RS: GET /reports, Authorization: Bearer ory_at_...
    RS->>AS: POST /introspect token=ory_at_... (RS authenticates)
    AS-->>RS: 200 active=true, sub, client_id, scope, aud, exp
    RS-->>C: 200 reports
    Note over C: Asha logs out
    C->>AS: POST /revoke token=ory_at_... (client authenticates)
    AS-->>C: 200
    C->>RS: GET /reports with the same token
    RS->>AS: POST /introspect token=ory_at_...
    AS-->>RS: 200 active=false
    RS-->>C: 401 invalid_token
```

## Introspection, message by message

### Request

A form-encoded `POST` with one required parameter ([RFC 7662 §2.1](https://www.rfc-editor.org/rfc/rfc7662#section-2.1)). Illustrative request to a generic authorization server (Hydra's endpoint and its lack of caller authentication come later):

```http
POST /introspect HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded
Authorization: Basic YXBpLmV4YW1wbGUuY29tOnNlY3JldA==

token=ory_at_VT3SJUxTjHMJ7vS...&token_type_hint=access_token
```

`token_type_hint` (`access_token` or `refresh_token`) is optional and only an optimisation; if the server cannot find the token with the hint, "it MUST extend its search across all of its supported token types".

The caller must be authorized: "To prevent token scanning attacks, the endpoint MUST also require some form of authorization to access this endpoint, such as client authentication … or a separate OAuth 2.0 access token" ([RFC 7662 §2.1](https://www.rfc-editor.org/rfc/rfc7662#section-2.1)). An open introspection endpoint is an oracle that answers "which of these random strings is a live token, and whose?".

### Response

JSON with one required member ([RFC 7662 §2.2](https://www.rfc-editor.org/rfc/rfc7662#section-2.2)):

| Member | Meaning |
|---|---|
| `active` | Required. `true` "will generally indicate that a given token has been issued by this authorization server, has not been revoked by the resource owner, and is within its given time window of validity" |
| `scope`, `client_id`, `username`, `token_type` | Optional metadata |
| `exp`, `iat`, `nbf` | Optional timestamps, as in JWT |
| `sub`, `aud`, `iss`, `jti` | Optional, as in JWT |

Two rules shape how a resource server uses it:

- **Inactive means nothing else.** "To avoid disclosing the internal state of the authorization server, an introspection response for an inactive token SHOULD NOT contain any additional claims beyond the required `active` claim" ([RFC 7662 §4](https://www.rfc-editor.org/rfc/rfc7662#section-4)). Expired, revoked, never existed and malformed all look the same.
- **Caching is a trade-off with a hard limit.** Resource servers may cache answers, but "If the response contains the `exp` parameter (expiration), the response MUST NOT be cached beyond the time indicated therein", and every second of caching is a window in which "a revoked token could be used at the protected resource" ([RFC 7662 §4](https://www.rfc-editor.org/rfc/rfc7662#section-4)).

> [!warning] Trap
> `active: true` is not "this request is allowed". The authorization server checks the token; the resource server still checks that `aud` includes itself, that `scope` covers the operation, and that `sub` may access *this* record. RFC 7662 §4 says the server must check whether the token "can be used at the resource server making the introspection call", but a server that does not know who is calling (as with Hydra's admin endpoint, below) cannot do that for you.

## Revocation, message by message

### Request

A form-encoded `POST` from the **client**, with its client authentication ([RFC 7009 §2.1](https://www.rfc-editor.org/rfc/rfc7009#section-2.1)). Illustrative request, using the demo's `app-web` credentials:

```http
POST /oauth2/revoke HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded
Authorization: Basic YXBwLXdlYjphcHAtd2ViLXNlY3JldC0wMTIzNDU2Nzg5

token=ory_at_VT3SJUxTjHMJ7vS...&token_type_hint=access_token
```

Servers "MUST support the revocation of refresh tokens and SHOULD support the revocation of access tokens" (§2). The server "first validates the client credentials … and then verifies whether the token was issued to the client making the revocation request"; a client can revoke only its own tokens.

### What else dies

RFC 7009 leaves the cascade partly to the server: if the token is a refresh token and the server supports access token revocation, it "SHOULD also invalidate all access tokens based on the same authorization grant"; if it is an access token, the server "MAY revoke the respective refresh token as well" (§2.1). Clients must be "prepared to handle unexpected token invalidation at any time".

### Response

"The authorization server responds with HTTP status code 200 if the token has been revoked successfully or if the client submitted an invalid token" (§2.2), because an invalid token needs no further action. A 503 means "the client must assume the token still exists and may retry". The body is ignored.

### Why revocation does not reach JWT validators

RFC 7009's implementation note explains it directly: with handle-style tokens the server can revoke because resource servers ask it; with self-contained tokens, "some (currently non-standardized) backend interaction between the authorization server and the resource server may be used when immediate access token revocation is desired", or the server issues "short-lived access tokens, which can be refreshed at any time using the corresponding refresh tokens" ([RFC 7009 §3](https://www.rfc-editor.org/rfc/rfc7009#section-3)).

## Seeing it: introspection and revocation in Hydra

The demo in `demos/03-protocols/02-09-introspection-revocation/` runs Ory Hydra v26.2.0 in memory, the toy login and consent UI from [[07 - Device Authorization Flow]] in auto-approve mode as `asha`, and two confidential clients, `app-web` and `reports-web`, both allowed `offline_access reports:read` for audience `https://api.example.com`. `run.sh` uses curl and jq; `jwtcheck/main.go` (Go standard library) plays a resource server that validates JWT access tokens locally against Hydra's JWKS, checking signature, `iss`, `aud` and `exp`.

The parts of `run.sh` that matter:

```bash
introspect() { curl -s -X POST $ADM/admin/oauth2/introspect -d "token=$1" "${@:2}"; }
active() { introspect "$1" | jq -c '{active}'; }
revoke() { # $1=client $2=token, rest: extra curl args
  curl -s -o "$WORK/body" -w '%{http_code}' -u "$1:$1-secret-0123456789" -X POST $PUB/oauth2/revoke -d "token=$2" "${@:3}"
  echo " $(cat "$WORK/body")"
}
```

`login app-web` runs the authorization code flow with PKCE and returns the token response; step 2 calls it three times, so `app-web` holds two independent grants and `reports-web` one. Step 10 restarts Hydra with `jwt.yml` (`strategies.access_token: jwt`).

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; two consecutive runs produced identical output apart from tokens, timestamps, key IDs and the last second of `expires_in`):

```text
Version:    v26.2.0
== 1. Discovery: which of the two endpoints does Hydra advertise?
{"revocation_endpoint":"http://127.0.0.1:20320/oauth2/revoke","introspection_endpoint":null}
== 2. Asha signs in to app-web twice (two grants) and to reports-web once
{"access_token":"ory_at_VT3SJUxTjHMJ7vS...r3Egrs","expires_in":3600,"refresh_token":"ory_rt_9Ru4dQ8RD7TGRP4...i4XZwc","scope":"offline_access reports:read","token_type":"bearer"}
== 3. A resource server introspects AT1 on the admin port, with no credentials
{
  "active": true,
  "scope": "offline_access reports:read",
  "client_id": "app-web",
  "sub": "asha",
  "exp": 1795927016,
  "iat": 1795923415,
  "nbf": 1795923415,
  "aud": [
    "https://api.example.com"
  ],
  "iss": "http://127.0.0.1:20320",
  "token_type": "Bearer",
  "token_use": "access_token"
}
HTTP/1.1 200 OK
Content-Type: application/json;charset=UTF-8
== 4. Introspecting the refresh token, a made-up token, and AT1 with a required scope it lacks
{"active":true,"token_use":"refresh_token","client_id":"app-web","sub":"asha"}
{"active":false}
{"active":false}
== 5. The public port has no introspection endpoint
POST http://127.0.0.1:20320/oauth2/introspect -> HTTP 404
== 6. app-web with a wrong secret, then reports-web with its own secret, try to revoke app-web's AT1
HTTP 401 {"error":"invalid_client","error_description":"Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method)."}
HTTP 200 
AT1 afterwards: {"active":true}
== 7. app-web revokes AT1 (an access token)
HTTP 200 
AT1: {"active":false}  RT1: {"active":false}  AT2 (other grant): {"active":true}  AT3 (other client): {"active":true}
refresh with RT1: {"error":"invalid_grant"}
== 8. Revoking a made-up token, and a refresh token with the wrong hint
HTTP 200 
HTTP 200 
RT2: {"active":false}  AT2: {"active":false}
== 9. Ravi (admin) revokes every consent Asha gave; reports-web's tokens die with it
DELETE /admin/oauth2/auth/sessions/consent?subject=asha&all=true -> HTTP 204
AT3: {"active":false}
== 10. Hydra restarted with strategies.access_token: jwt
access token is a JWT: eyJhbGciOiJSUzI1NiIsImtp...  (2 dots)
introspection: {"active":true,"sub":"asha","aud":["https://api.example.com"]}
local check:   ACCEPT: signature valid (kid ea841cbb...), iss and aud match, expires in 3601s
HTTP 200 
introspection: {"active":false}
local check:   ACCEPT: signature valid (kid ea841cbb...), iss and aud match, expires in 3601s
```

### Reading the output

- **Step 1:** Hydra's discovery document lists `revocation_endpoint` but not `introspection_endpoint`. Introspection is an admin-side function in Hydra, and resource servers are configured with its URL directly.
- **Step 3:** a full RFC 7662 response, plus Hydra's `token_use`, obtained from the admin port without any credentials. Note `aud`: Hydra reports it, and the resource server must compare it with its own identifier.
- **Step 4:** the refresh token introspects as active with `token_use: refresh_token`, so a resource server must reject tokens whose `token_use` is not `access_token`. A made-up token returns only `{"active":false}`, as RFC 7662 §4 recommends. Hydra also accepts a non-standard `scope` parameter: asking about `AT1` with `scope=reports:write`, which it does not have, also returned plain `{"active":false}`. That answer cannot be told apart from "revoked".
- **Step 5:** there is no introspection on the public port. Resource servers need network access to the admin port, or a proxy in front of it.
- **Step 6:** a wrong secret gets 401 `invalid_client`. But `reports-web`, correctly authenticated, trying to revoke `app-web`'s token got **200** with an empty body, while the token stayed active. RFC 7009 §2.1 says such a request "is refused and the client is informed of the error".
- **Step 7:** revoking the *access* token also revoked the refresh token of the same grant (RT1 inactive, refresh fails with `invalid_grant`). Asha's other `app-web` grant (AT2) and her `reports-web` grant (AT3) were untouched. Revocation is per grant, not per user or per client.
- **Step 8:** revoking a made-up token returns 200, as RFC 7009 §2.2 requires. Revoking RT2 with the wrong hint still worked, and took AT2 with it.
- **Step 9:** the admin route. Deleting all of Asha's consent sessions also removed the tokens issued under them: AT3 became inactive. This is the "offboard a user" lever.
- **Step 10, the core comparison:** with JWT access tokens, Hydra still records the token, so introspection reports it inactive after revocation. The local validator, which checks only signature, issuer, audience and expiry, still says ACCEPT, and will for the next hour.

## How it looks in Ory

### Hydra v26.2.0

| Function | Endpoint | Source |
|---|---|---|
| Introspection | `POST /admin/oauth2/introspect` on the admin port only | `oauth2/handler.go`: `admin.POST(IntrospectPath, …)`, handler `introspectOAuth2Token` |
| Revocation | `POST /oauth2/revoke` on the public port, wrapped in Hydra's public CORS middleware | `oauth2/handler.go`: `public.Handler("POST", RevocationPath, …)`, handler `revokeOAuth2Token` |
| Revoke a user's consents and their tokens | `DELETE /admin/oauth2/auth/sessions/consent?subject=…&client=…` or `?subject=…&all=true` | `consent/handler.go`, `revokeOAuth2ConsentSessions`; the persister deletes access and refresh tokens of the revoked consents (`persistence/sql/persister_consent.go`) |
| Delete all access tokens of a client | `DELETE /admin/oauth2/tokens?client_id=…` | `oauth2/handler.go`, `deleteOAuth2Token` |

Behaviours confirmed in source and in the run:

- **Introspection has no authentication of its own.** The admin port is trusted as a whole. RFC 7662 §2.1 requires authorization at the introspection endpoint, so in a Hydra deployment that requirement is met by **network placement**: the admin port reachable only from resource servers and operators, or a proxy in front of it that authenticates callers. [[10 - Hydra Configuration, Database and Deployment]] and [[11 - Common Hydra Mistakes and Debugging]] return to this.
- **Revocation is per grant and symmetric.** `fosite/handler/oauth2/revocation.go`, `RevokeToken`, finds the request behind either token and calls both `RevokeRefreshToken` and `RevokeAccessToken` for that request ID. Revoking an access token therefore also revokes its refresh token, which RFC 7009 permits ("MAY").
- **Wrong-client revocation is silent.** The same function returns `ErrUnauthorizedClient` when the token belongs to another client, but `WriteRevocationResponse` in `fosite/revoke_handler.go` writes a body only for `invalid_request` and `invalid_client` and answers 200 for everything else. Do not treat a 200 from Hydra's revocation endpoint as proof that a token is dead if there is any chance the client ID is wrong; introspect to confirm.
- **JWT access tokens are revocable at Hydra, not at local validators.** Introspection consults Hydra's store even for JWTs; local validation does not. Switching to `strategies.access_token: jwt` moves revocation's reach from "every introspecting resource server" to "nobody until `exp`" for resource servers that validate locally ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).

> [!danger] Production-critical
> Never expose Hydra's admin port to the internet or to untrusted workloads. It answers introspection for any token without credentials, and the same port can create clients and accept login challenges. Resource servers that introspect need a network path to it; give them that path and nothing more.

### Oathkeeper as the introspecting gateway

Ory Oathkeeper's `oauth2_introspection` authenticator (v26.2.0, `pipeline/authn/authenticator_oauth2_introspection.go`) introspects bearer tokens for every request it proxies. Its configuration includes `introspection_url`, `required_scope`, `target_audience`, `trusted_issuers`, `pre_authorization` (client credentials to authenticate the introspection call) and `introspection_request_headers`. It rejects tokens whose `token_use` is not `access_token`, inactive tokens, expired tokens, and tokens whose `aud` lacks a configured target audience.

It can cache results. The schema describes `cache.ttl` as able to "override the default behaviour of using the token exp time" (`.schema/config.schema.json`). With caching on and no `ttl`, a revoked token keeps passing the gateway until it expires, which is exactly the trade-off RFC 7662 §4 warns about. If you enable the cache, set a short `ttl`. [[02 - Oathkeeper Rules]] and [[Lab 11 - Protecting an API with Oathkeeper]] use this authenticator.

### Kratos sessions

Kratos sessions are not OAuth tokens, but the same idea applies: `GET /sessions/whoami` is Kratos's "introspection", and `DELETE /admin/identities/{id}/sessions` its revocation ([[05 - Sessions, Cookies and Tokens in Kratos]]). The capstone uses that path for browser traffic and Hydra's for machine clients.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Logged-out user's token still works at one API but not another | One API introspects, the other validates JWTs locally or caches introspection too long |
| Revocation returns 200 but the token still introspects active | Revoked with the wrong client's credentials; Hydra answers 200 without revoking |
| Refresh fails right after the app revoked an access token | Hydra revokes the whole grant, refresh token included |
| Resource server accepts refresh tokens as access tokens | It checks `active` but not `token_use` |
| Resource server accepts tokens meant for other APIs | It checks `active` but not `aud` |
| Introspection calls fail with 404 | Sent to the public port; Hydra serves it on the admin port only |
| Every API call adds tens of milliseconds | Introspection on every request without caching; add a short cache, bounded by `exp` |
| Offboarded user keeps API access for an hour | JWT access tokens with local validation and default `ttl.access_token: 1h` |
| Anyone on the network can probe tokens | Admin port reachable beyond resource servers |

## Debugging

- **Introspect by hand first.** `curl -s -X POST http://hydra-admin:4445/admin/oauth2/introspect -d token=…` tells you in one call whether a token is live, whose it is, which client got it and for which audience.
- **Check `token_use`, `aud`, `client_id`, `exp`** in that answer before suspecting the resource server's code.
- **After revoking, introspect again.** It is the only way to confirm a Hydra revocation took effect, given the silent wrong-client case.
- **When a token "survives" logout,** ask what the resource server consults on each request. If the answer is "the JWKS only", revocation cannot reach it.
- **For Oathkeeper,** look at its log for "Access token is not active" versus "Token audience is not intended for target audience", and check whether caching is enabled and with which `ttl`.

## When to use which

| Situation | Choice |
|---|---|
| Resource server can reach the authorization server cheaply, and revocation must be immediate | Opaque tokens with introspection, small cache (seconds) bounded by `exp` |
| Many resource servers, high request rates, revocation within minutes is acceptable | JWT access tokens with local validation, short `ttl.access_token` (minutes), revocable refresh tokens |
| Gateway in front of many services | Introspect once at the gateway (Oathkeeper `oauth2_introspection`), pass a trusted identity header or a short-lived internal token to services |
| Client logout, app uninstall, account unlink | Client calls revocation for its refresh token (and access token) |
| Offboarding a user across all clients | Admin revocation of the user's consent sessions, plus Kratos session revocation |
| Resource server in another organization | It cannot reach your admin port; give it JWTs with short lifetimes, or a dedicated authenticated introspection proxy |

## Key takeaways

- Introspection lets a resource server ask whether a token is active and what it carries; revocation lets a client kill a token and, depending on the server, its grant.
- An introspection endpoint must require authorization, must answer only `active: false` for dead tokens, and its answers must never be cached past `exp`.
- `active: true` is the start of authorization, not the end: check `token_use`, `aud`, `scope` and the subject yourself.
- Revocation reaches only resource servers that ask. JWT validators that check only signature and expiry learn about it at `exp`.
- Hydra v26.2.0 serves introspection on the unauthenticated admin port only, revokes per grant (both tokens), revokes consents and their tokens through the admin API, and answers 200 without revoking when the wrong client asks.

## Common misconceptions

- **"Introspection is only for opaque tokens."** It works for JWTs too, and is the only way a JWT-receiving API learns about revocation.
- **"A 200 from the revocation endpoint means the token is dead."** In RFC 7009 a 200 also covers invalid tokens; in Hydra v26.2.0 it also covers "you were not allowed to revoke that".
- **"`active: true` means the request is authorized."** It means the token is live. Audience, scope and resource ownership are the resource server's job.
- **"Revoking a user's access token logs them out."** It kills that grant's tokens. Other grants, other clients, Kratos sessions and locally validated JWTs are separate.
- **"Caching introspection forever is fine because tokens expire."** Every cached second is a second in which a revoked token works.

## Self-check questions

1. Why must the introspection endpoint require authorization, and how does a Hydra deployment meet that requirement?
2. What should a resource server check after receiving `active: true` from Hydra?
3. In step 7, revoking the access token AT1 also killed RT1 but not AT2. Explain both outcomes.
4. What did step 6 reveal about Hydra's revocation endpoint, and how should a client defend against it?
5. Why did the local validator accept the revoked JWT in step 10, and what two settings limit the damage?
6. A gateway introspects with caching enabled and no `ttl`. What happens after an administrator revokes a token?

> [!success]- Answers
> 1. Otherwise anyone can use it as an oracle to test guessed or stolen token values and learn whose they are (RFC 7662 §2.1 and §4, "token scanning"). Hydra serves introspection only on the admin port with no authentication of its own, so the deployment must restrict network access to that port to resource servers and operators, or put an authenticating proxy in front.
> 2. That `token_use` is `access_token`, that `aud` contains its own identifier, that `scope` covers the operation, that `exp` is in the future (and that any cache entry does not outlive it), and that `sub` may access the specific resource.
> 3. Hydra revokes by grant (request ID): `RevokeToken` revokes both the refresh token and the access tokens of the request the token belongs to. AT2 was issued under a separate authorization (a second login), so it belongs to a different grant.
> 4. A correctly authenticated client revoking a token that belongs to another client got HTTP 200 without the token being revoked, because fosite writes 200 for `unauthorized_client`. A client should revoke only with the credentials of the client the token was issued to, and verify with introspection when it matters (for example during incident response).
> 5. Revocation changes Hydra's store; the local validator never consults it, it checks only signature, issuer, audience and expiry, all still valid. A short `ttl.access_token` limits how long revoked tokens keep working, and introspecting (or a revocation feed) on sensitive operations closes the gap.
> 6. The cached `active: true` result keeps being served until the token's `exp`, so the revoked token passes the gateway for the rest of its lifetime. Set a short `cache.ttl`.

## Exercises

1. Put a tiny Go reverse proxy in front of Hydra's admin `/admin/oauth2/introspect` that requires a bearer token from a list of resource-server credentials and rejects everything else. Point the `introspect` function in `run.sh` at it and rerun.
2. Add an introspection cache to a resource server with a 10-second TTL bounded by `exp`. Revoke a token and measure the window in which it still works.
3. Rerun step 7 revoking the *refresh* token instead of the access token. Does Hydra behave differently? Compare with RFC 7009 §2.1's SHOULD and MAY.
4. Write a script for Ravi that offboards Asha completely: Kratos sessions, Hydra consent sessions for all clients, and a check that each of her known tokens introspects inactive.
5. In [[Lab 11 - Protecting an API with Oathkeeper]], enable the `oauth2_introspection` cache without `ttl`, revoke a token, and record how long it keeps passing. Then set `ttl: 5s` and repeat.

## What changed in your mental model?

Before: a token is valid until it expires, and revocation is a button somewhere. After: "valid" is a question someone has to ask the authorization server, and revocation reaches exactly the parties that ask, for as long as they do not cache the answer. You now trace every resource server's validation path and ask whether it would notice a revocation, and when.

## Can you explain this to a teammate?

A teammate says "we revoke tokens on logout, so we're fine" about a system where three APIs validate Hydra JWTs locally and one introspects. In two minutes, using step 10 of the demo, explain which APIs honour the logout and when the others will.

## Red-team this design

> Hydra's admin port is exposed on the internal network so any team can introspect. Resource servers check `active` only. A gateway introspects with caching enabled and no TTL. The mobile app revokes tokens on logout by calling the revocation endpoint with a hard-coded client ID that differs from the one used to obtain the tokens, and treats any 200 as success. Access tokens are JWTs with a 12-hour lifetime; two APIs validate them locally.

What can go wrong?

> [!success]- Discussion
> - **Admin port open to the internal network:** any compromised internal workload can probe tokens, and also create OAuth clients and accept login challenges through the same port.
> - **Only `active` checked:** refresh tokens and tokens for other APIs are accepted; check `token_use`, `aud` and `scope`.
> - **Cache without TTL:** revoked tokens pass the gateway until `exp`, up to 12 hours.
> - **Revocation with the wrong client ID:** Hydra answers 200 and revokes nothing, so logout silently fails; the app believes it succeeded.
> - **12-hour JWTs validated locally:** logout and offboarding have no effect on those two APIs for up to 12 hours.
> - **Better design:** admin port reachable only from the resource servers and operators (or behind an authenticating proxy), full checks on introspection results, a cache TTL of seconds, revocation with the issuing client's credentials followed by introspection in tests, access tokens of minutes, and introspection for sensitive operations.

## Common interview and system-design question

*"How do you make logout and account suspension take effect immediately across your APIs?"* A strong answer explains that it depends on how each resource server validates tokens. Opaque tokens with introspection (with a short, `exp`-bounded cache) see revocation at once; locally validated JWTs see it only at `exp`, so they need short lifetimes, revocable refresh tokens, and introspection or a revocation feed for sensitive operations. It describes the revocation endpoint (client-initiated, per grant, 200 for unknown tokens) and an admin path for revoking all of a user's grants, and it protects the introspection endpoint. Strong candidates mention that `active: true` still needs audience and scope checks, and that browser sessions (Kratos) need their own revocation.

## What to build next

Do exercise 1: an authenticated introspection proxy is the piece most Hydra deployments are missing, and building it makes the RFC 7662 §2.1 requirement concrete. Then read [[10 - Calling APIs with Access Tokens]], which puts these checks inside a real resource server.

**Next:** [[10 - Calling APIs with Access Tokens]]
