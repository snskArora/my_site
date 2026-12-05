#iam-ory #protocols #hydra

# Calling APIs with access tokens

> [!abstract] What you will learn
> - How a client sends an access token to an API (RFC 6750): the `Authorization: Bearer` header, the two discouraged alternatives, and why tokens never go in URLs.
> - The full list of checks a resource server performs before serving a request, in order: extraction, validity, token kind, issuer, audience, expiry, scope, and the object-level check OAuth cannot do for you.
> - How to answer failures correctly with `WWW-Authenticate`: `invalid_request` (400), `invalid_token` (401), `insufficient_scope` (403), and no error code at all when no token was sent.
> - Why audience checks are the control that stops a token for one API being replayed at another (RFC 9700).
> - A Go resource server that accepts Ory Hydra v26.2.0 tokens both ways, introspection for opaque tokens and local validation for JWTs, captured rejecting every bad request.
> - The latency, availability and revocation trade-offs between the two validation styles.

## The problem

A client has an access token. Every chapter so far has been about getting one ([[03 - Authorization Code Flow with PKCE]], [[06 - Client Credentials]], [[07 - Device Authorization Flow]]). This chapter is about the moment it is used: the client calls `api.example.com`, and the API must decide, from one header, whether to serve the request.

That decision is where most real OAuth vulnerabilities live. Authorization servers are few and heavily reviewed; resource servers are many, written by every team, and each one has to get the same checks right. A resource server that checks the signature but not the audience accepts tokens minted for any other API. One that checks scope but not ownership lets Asha read Ravi's reports. One that accepts tokens in the URL leaks them into access logs. The token format and the authorization server cannot fix any of these.

## Bearer tokens

OAuth 2.0's default access tokens are **bearer tokens**: "Any party in possession of a bearer token (a 'bearer') can use it to get access to the associated resources (without demonstrating possession of a cryptographic key)" ([RFC 6750 abstract](https://www.rfc-editor.org/rfc/rfc6750)). RFC 6750 ("The OAuth 2.0 Authorization Framework: Bearer Token Usage", October 2012) defines how to send them and how resource servers report errors. Possession is everything, so every place a token is copied to (a log, a URL, a browser history, a compromised service) is a place it can be stolen from and used. [[04 - Sender-Constrained Tokens - DPoP and mTLS]] covers tokens that are bound to a key; this chapter is about the bearer tokens almost every API receives today.

### Sending the token

RFC 6750 §2 defines three methods, and "Clients MUST NOT use more than one method to transmit the token in each request":

| Method | Example | Status |
|---|---|---|
| Authorization header (§2.1) | `Authorization: Bearer ory_at_...` | "Clients SHOULD make authenticated requests with a bearer token using the `Authorization` request header field … Resource servers MUST support this method" |
| Form body (§2.2) | `access_token=...` in an `application/x-www-form-urlencoded` POST | "SHOULD NOT be used except in application contexts where participating browsers do not have access to the `Authorization` request header field"; never with `GET` |
| URI query (§2.3) | `GET /reports?access_token=...` | "SHOULD NOT be used unless it is impossible to transport the access token in the `Authorization` request header field or the HTTP request entity-body", because of "the high likelihood that the URL containing the access token will be logged" |

RFC 9700 turns the last one into a prohibition: "Clients MUST NOT pass access tokens in a URI query parameter in the way described in Section 2.3 of [RFC6750]" ([RFC 9700 §4.3.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.3.2)), as covered in [[01 - HTTP for Identity Engineers]]. Support only the header.

### Answering failures

When a request has no usable token, or the token does not allow the request, the resource server "MUST include the HTTP `WWW-Authenticate` response header field" with the `Bearer` scheme ([RFC 6750 §3](https://www.rfc-editor.org/rfc/rfc6750#section-3)). The error codes ([RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)):

| Code | Status | When |
|---|---|---|
| `invalid_request` | 400 | Malformed request, including one that "uses more than one method for including an access token" |
| `invalid_token` | 401 | "expired, revoked, malformed, or invalid for other reasons"; the client "MAY request a new access token and retry" |
| `insufficient_scope` | 403 | "The request requires higher privileges than provided by the access token"; MAY include `scope` with what is needed |
| *(none)* | 401 | "If the request lacks any authentication information (e.g., the client was unaware that authentication is necessary or attempted using an unsupported authentication method), the resource server SHOULD NOT include an error code or other error information" |

The distinction between 401 and 403 matters to clients: 401 `invalid_token` means "get a new token" (refresh, or log in again); 403 `insufficient_scope` means "a new token with the same scopes will not help; ask for more scope or give up". RFC 9068 adds that for JWT access tokens "in case of any failure in the validation checks … the authorization server response MUST include the error code `invalid_token`" ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)).

## The resource server's checks

```mermaid
sequenceDiagram
    autonumber
    participant C as "app-web (client)"
    participant RS as "api.example.com (reports-api)"
    participant AS as "auth.example.com (Hydra)"
    C->>RS: GET /reports/asha, Authorization: Bearer token
    Note over RS: 1. Extract: exactly one method, Bearer scheme
    alt token is a JWT
        Note over RS: 2a. Fetch JWKS once per key ID, verify signature, alg pinned
        Note over RS: 3a. iss equals expected issuer, aud contains this API, exp in future
    else token is opaque
        RS->>AS: POST /admin/oauth2/introspect token=...
        AS-->>RS: active, token_use, aud, scope, sub, client_id, exp
        Note over RS: 2b. active true, token_use access_token, aud contains this API
        Note over RS: 3b. Cache the answer for seconds, never past exp
    end
    Note over RS: 4. Scope: does the token allow this operation?
    Note over RS: 5. Object: may sub access asha's reports?
    RS-->>C: 200, or 401/403 with WWW-Authenticate
```

1. **Extraction.** Exactly one transport method; the `Bearer` scheme (case-insensitive). No token: 401 with a bare challenge.
2. **Validity.** For a JWT: signature against the issuer's published keys, with the algorithm pinned rather than taken from the token ([[13 - JWT Validation and Attacks]]). For an opaque token: an introspection call ([[09 - Introspection and Revocation]]).
3. **Kind, issuer, audience, time.** The token must be an *access* token (not a refresh or ID token), from the expected issuer, addressed to this API, and not expired. RFC 9068 lists the JWT version of these checks: `typ` must be `at+jwt` or `application/at+jwt`, `iss` "MUST exactly match", `aud` must contain the resource server's identifier, `alg: none` must be rejected, and the current time "MUST be before the time represented by the `exp` claim" with at most "a few minutes" of leeway ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)).
4. **Scope.** The token's scopes must include what this operation needs ([[04 - Scopes, Consent and Grants]]).
5. **Object-level authorization.** The token says *who* (`sub`) and *what kind of access* (scope). Whether this particular `sub` may read *this particular* record is the API's own rule, using its own data or a permission service ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]). OAuth has nothing to say about it.

> [!danger] Production-critical
> Audience is the check that turns "a valid token from our authorization server" into "a token meant for this API". RFC 9700 §2.3: access tokens "SHOULD be audience-restricted to a specific resource server", and every resource server must verify "whether the access token sent with that request was meant to be used for that particular resource server. If it was not, the resource server MUST refuse to serve the respective request." Without it, a compromised or malicious API that receives tokens can replay them at every other API (RFC 9700 §4.9 and §4.10.2).

## Seeing it: a resource server for Hydra tokens

The demo in `demos/03-protocols/02-10-calling-apis/` runs Ory Hydra v26.2.0 in memory with three confidential clients:

- `app-web`: opaque access tokens (`"access_token_strategy": "opaque"`), audience `https://api.example.com`.
- `app-web-jwt`: the same, but JWT access tokens (`"access_token_strategy": "jwt"`). Hydra lets each client choose its token strategy.
- `billing-web`: opaque tokens for a *different* audience, `https://billing.example.com`.

The toy UI from [[07 - Device Authorization Flow]] signs in and consents as `asha`. `api/main.go` is `reports-api` (Go 1.27.4, standard library only), with `GET /reports/{owner}` requiring `reports:read` and `POST /reports` requiring `reports:write`. It tells the token kinds apart by shape: three dot-separated parts starting with `eyJ` is a JWT, validated locally; anything else is introspected at Hydra's admin endpoint with a 5-second cache bounded by `exp`.

Token extraction, following RFC 6750 §2 and §3.1:

```go
func extract(r *http.Request) (string, *authError) {
	h := r.Header.Get("Authorization")
	q := r.URL.Query().Has("access_token")
	switch {
	case h != "" && q:
		return "", &authError{400, "invalid_request", "more than one method used to send the token", ""}
	case q: // not a supported method here, so treated like no credentials (RFC 6750 §3.1)
		return "", &authError{401, "", "access_token in the URL is not accepted", ""}
	case h == "":
		return "", &authError{401, "", "", ""}
	}
	scheme, tok, ok := strings.Cut(h, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || tok == "" {
		return "", &authError{401, "", "", ""}
	}
	return tok, nil
}
```

The introspection path checks `active`, `token_use` and `aud`, then caches:

```go
	switch {
	case !i.Active:
		return nil, &authError{401, "invalid_token", "token is not active", ""}
	case i.TokenUse != "access_token":
		return nil, &authError{401, "invalid_token", "not an access token", ""}
	case !slices.Contains(i.Aud, audience):
		return nil, &authError{401, "invalid_token", "token audience does not include " + audience, ""}
	}
	p := &principal{sub: i.Sub, clientID: i.ClientID, scope: strings.Fields(i.Scope), via: "introspection"}
	until := time.Now().Add(cacheTTL)
	if exp := time.Unix(i.Exp, 0); exp.Before(until) {
		until = exp
	}
```

The JWT path pins the algorithm, finds the key by `kid` (refetching the JWKS for an unknown `kid`, which is how it survives key rotation, [[12 - JWT Algorithms, Keys and JWKS]]), and checks the claims:

```go
	if h.Alg != "RS256" {
		return bad("unexpected alg " + h.Alg)
	}
	k := key(h.Kid)
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	now := time.Now().Unix()
	switch {
	case k == nil:
		return bad("unknown signing key")
	case rsa.VerifyPKCS1v15(k, crypto.SHA256, sum[:], sig) != nil:
		return bad("bad signature")
	case c.Iss != issuer:
		return bad("wrong issuer")
	case !slices.Contains(c.Aud, audience):
		return bad("token audience does not include " + audience)
	case now >= c.Exp:
		return bad("token expired")
	case c.Nbf != 0 && now < c.Nbf:
		return bad("token not yet valid")
	}
	return &principal{sub: c.Sub, clientID: cid.ClientID, scope: c.Scp, via: "local JWT validation (typ " + h.Typ + ")"}, nil
```

Scope and ownership come last, in one wrapper and one handler:

```go
func protect(scope string, next func(http.ResponseWriter, *http.Request, *principal)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, err := authenticate(r)
		if err == nil && !slices.Contains(p.scope, scope) {
			err = &authError{403, "insufficient_scope", "requires " + scope, scope}
		}
		...
	}
}
...
		owner := r.PathValue("owner")
		if owner != p.sub { // object-level check: the token says who, the API decides what
```

> [!warning] Toy code
> The API listens on plain HTTP, calls Hydra's admin port without authentication (acceptable only on a private network, [[09 - Introspection and Revocation]]), accepts only RS256, and keeps its key and introspection caches in process memory without size limits. It does not enforce RFC 9068's `typ: at+jwt` check, for a reason explained below.

`run.sh` creates the clients, obtains four tokens (opaque `reports:read`, JWT `reports:read`, opaque for billing, opaque `reports:read reports:write`), then calls the API with curl and prints the status line, the `WWW-Authenticate` header and the body.

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; two consecutive runs produced identical output apart from token prefixes):

```text
Version:    v26.2.0
tokens: opaque ory_at_L7fZd...  jwt eyJhbGciOiJS...  billing ory_at_IHJLr...  writer ory_at_Dn6L_...
== 1. How the token travels
no token                                     401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api"
Authorization: Bearer (opaque)               200 OK  | {"owner":"asha","reports":["q3-revenue"]}
Authorization: Bearer (JWT)                  200 OK  | {"owner":"asha","reports":["q3-revenue"]}
?access_token= in the URL                    401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api"
header and URL at once                       400 Bad Request  | Www-Authenticate: Bearer realm="reports-api", error="invalid_request", error_description="more than one method used to send the token"  | {"error":"invalid_request"}
Authorization: Basic (wrong scheme)          401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api"
== 2. What the API checks
token for billing.example.com                401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api", error="invalid_token", error_description="token audience does not include https://api.example.com"  | {"error":"invalid_token"}
JWT with sub changed to ravi                 401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api", error="invalid_token", error_description="bad signature"  | {"error":"invalid_token"}
made-up opaque token                         401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api", error="invalid_token", error_description="token is not active"  | {"error":"invalid_token"}
POST /reports with reports:read only         403 Forbidden  | Www-Authenticate: Bearer realm="reports-api", error="insufficient_scope", error_description="requires reports:write", scope="reports:write"  | {"error":"insufficient_scope"}
POST /reports with reports:write             201 Created
Asha's token, Ravi's reports                 403 Forbidden  | {"error":"forbidden"}
== 3. Revocation versus the API's 5-second introspection cache
opaque, right after revocation               200 OK  | {"owner":"asha","reports":["q3-revenue"]}
JWT, right after revocation                  200 OK  | {"owner":"asha","reports":["q3-revenue"]}
opaque, 6 s later                            401 Unauthorized  | Www-Authenticate: Bearer realm="reports-api", error="invalid_token", error_description="token is not active"  | {"error":"invalid_token"}
JWT, 6 s later                               200 OK  | {"owner":"asha","reports":["q3-revenue"]}

== API log
[api] listening on 127.0.0.1:20333, audience https://api.example.com, cache 5s
[api] GET /reports/asha -> 401 
[api] GET /reports/asha -> sub=asha client=app-web scope=[reports:read] via introspection
[api] GET /reports/asha -> sub=asha client=app-web-jwt scope=[reports:read] via local JWT validation (typ JWT)
[api] GET /reports/asha -> 401 access_token in the URL is not accepted
[api] GET /reports/asha -> 400 invalid_request more than one method used to send the token
[api] GET /reports/asha -> 401 
[api] GET /reports/asha -> 401 invalid_token token audience does not include https://api.example.com
[api] GET /reports/ravi -> 401 invalid_token bad signature
[api] GET /reports/asha -> 401 invalid_token token is not active
[api] POST /reports -> 403 insufficient_scope requires reports:write
[api] POST /reports -> sub=asha client=app-web scope=[reports:read reports:write] via introspection
[api] GET /reports/ravi -> sub=asha client=app-web scope=[reports:read] via introspection (cached)
[api]   owner check: asha may not read ravi's reports -> 403
[api] GET /reports/asha -> sub=asha client=app-web scope=[reports:read] via introspection (cached)
[api] GET /reports/asha -> sub=asha client=app-web-jwt scope=[reports:read] via local JWT validation (typ JWT)
[api] GET /reports/asha -> 401 invalid_token token is not active
[api] GET /reports/asha -> sub=asha client=app-web-jwt scope=[reports:read] via local JWT validation (typ JWT)
```

### Reading the output

- **No token, wrong scheme, token in the URL:** all three get 401 with a bare `Bearer realm="reports-api"` challenge and no error code, as RFC 6750 §3.1 prescribes when the request lacks usable credentials. The API refuses the URL method outright; only the server log says why.
- **Header and URL together:** 400 `invalid_request`, the case RFC 6750 names explicitly.
- **Opaque and JWT both work:** the log shows the same principal (`sub=asha`, `scope=[reports:read]`) reached two ways. The rest of the API does not care which.
- **Billing token:** a perfectly valid, active Hydra token for the same user, rejected because its audience is `https://billing.example.com`. This single check is what stops a token leaked from the billing service from opening the reports API.
- **Forged JWT:** changing `sub` to `ravi` breaks the signature. The API never looked at the claims.
- **Scope:** `reports:read` cannot `POST`; the 403 tells the client exactly which scope it lacks (`scope="reports:write"`). A token with `reports:write` succeeds.
- **Ownership:** Asha's token is valid, for this API, with the right scope, and is still refused for Ravi's reports. That decision came from the API's own rule, not from the token.
- **Revocation:** after both tokens were revoked at Hydra, the opaque token kept working for the remainder of the 5-second cache, then failed. The JWT kept working, and will until its `exp`, because local validation never asks Hydra ([[09 - Introspection and Revocation]]).

## How it looks in Ory

### What Hydra puts in the token

| Item | Opaque (default) | JWT (`strategies.access_token: jwt`, or per client `access_token_strategy`) |
|---|---|---|
| Format | `ory_at_` + random + `.` + signature | RS256 JWT signed with the `hydra.jwt.access-token` key set |
| How an API learns `sub`, `scope`, `aud` | `POST /admin/oauth2/introspect` | Claims `sub`, `scp` (a list by default), `aud`, `client_id`, `iss`, `exp` |
| Header `typ` | n/a | `JWT` (captured in the log above), not RFC 9068's `at+jwt` |
| Audience | From the `audience` request parameter, limited to the client's registered `audience` list | Same, in the `aud` claim |
| Revocation reaches the API | On the next introspection (after any cache) | Only at `exp` for local validators |

Two practical consequences:

- **The `typ` check.** RFC 9068 §4 says resource servers MUST reject JWT access tokens whose `typ` is not `at+jwt`. A strictly compliant RFC 9068 library rejects Hydra v26.2.0's JWT access tokens. Either configure the library to accept `JWT` for this issuer, or use opaque tokens and introspection. This was found in [[11 - JWT Anatomy]]; the demo's API accepts `typ: JWT` deliberately and logs it.
- **The scope claim.** Hydra writes scopes as `scp`, a JSON array, by default (`strategies.jwt.scope_claim`, values `list`, `string` or `both`). Libraries that expect RFC 9068's space-separated `scope` string need `string` or `both`.

### Where the checks live in an Ory deployment

| Check | Where it can live |
|---|---|
| Token validity, kind, audience, expiry | The API itself (as in the demo), or Oathkeeper in front of it with the `oauth2_introspection` or `jwt` authenticator and `target_audience` ([[03 - Edge Authentication Patterns]]) |
| Scope | Oathkeeper `required_scope`, or the API |
| Object-level authorization | The API, or Keto via the API or Oathkeeper's `remote_json` authorizer ([[09 - Integrating Keto into Apps and Gateways]]) |

If a gateway validates tokens, the API must still be unreachable except through the gateway, and must still enforce object-level rules. [[08 - API Gateway Authorization]] discusses the split.

## In the homelab

The capstone serves browsers with Kratos sessions at the gateway rather than access tokens ([[10 - Tokens vs Sessions]]). Access tokens appear where a machine or a tool calls an API: scripts and CLIs calling homelab APIs with tokens from Hydra. Each such API needs exactly the checks in this chapter, with its own audience value (for example a dedicated `https://metrics-api.lab.sanskararora.in`-style identifier per API, chosen when the capstone is designed), so that a token issued for one tool cannot be used on another.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Token for one API works at another | Missing `aud` check, or both APIs share one audience value |
| Refresh tokens or ID tokens accepted as access tokens | `token_use` (introspection) or `typ` (JWT) not checked; see [[13 - JWT Validation and Attacks]] for the ID token case |
| Tokens appear in access logs or analytics | Clients send them in URLs; the API accepts the URL method |
| Clients loop on 401 after a scope change | API returns 401 instead of 403 `insufficient_scope`, so clients refresh instead of asking for scope |
| RFC 9068 library rejects every Hydra JWT | Hydra's `typ` is `JWT`; library requires `at+jwt` |
| Scope checks always fail on JWTs | Library reads `scope` (string); Hydra writes `scp` (list) by default |
| Valid users get 403 on their own data after migration | Object-level check compares `sub` with the wrong identifier (email versus Kratos identity ID) |
| API slows down or fails when Hydra is slow | Introspection on every request with no cache, no timeout, or no circuit breaker |
| Revoked users keep access | JWT validation without short lifetimes, or a long introspection cache |

## Debugging

- **Reproduce with curl** and look at the status and `WWW-Authenticate` first: `curl -si -H "Authorization: Bearer $T" https://api.example.com/reports/asha | grep -i '^HTTP\|^www-auth'`. The error code tells you which check failed.
- **Introspect or decode the token** ([[02 - Inspecting and Validating Tokens Safely]]) and compare `aud`, `iss`, `exp`, scopes and `sub` with what the API expects. Most "valid token rejected" reports are an audience or issuer string mismatch: trailing slashes, `http` versus `https`, or the public versus internal issuer URL.
- **Log decisions, not tokens.** Log `sub`, `client_id`, scopes, the check that failed and the token's hash or `jti`, never the token itself (RFC 9700 §4.9.3: the resource server "MUST treat access tokens like other sensitive secrets and not store or transfer them in plaintext").
- **When only JWTs fail after a while,** suspect key rotation and a JWKS cache that does not refetch on unknown `kid`.

## When to use which validation style

| Situation | Choice |
|---|---|
| Few APIs on the same network as Hydra, revocation must be immediate | Opaque tokens, introspection, cache of a few seconds |
| Many APIs or high request rates | JWT access tokens validated locally, lifetimes of minutes, refresh tokens for continuity |
| A gateway fronts everything | Validate at the gateway (introspection or JWT), forward a verified identity to services that only the gateway can reach, keep object-level checks in services |
| APIs outside your network or organization | JWTs with short lifetimes and strict audience; they cannot reach your admin port |
| Sensitive operations (payments, admin actions) | Introspect even if the token is a JWT, or require step-up ([[05 - Step-Up Authentication Challenge]]) |

## Key takeaways

- Send tokens only in the `Authorization: Bearer` header; refuse URL tokens.
- A resource server checks, in order: one transport method, validity (signature or introspection), token kind, issuer, audience, expiry, scope, and then its own object-level rule.
- Audience is the check that keeps a token for one API from working at another. Without it, every API is as weak as the weakest one that receives tokens.
- Report failures with `WWW-Authenticate`: no error code when there was no token, `invalid_token` (401) for bad tokens, `insufficient_scope` (403) for missing scope, `invalid_request` (400) for malformed requests.
- Hydra issues opaque tokens (introspect them) or RS256 JWTs with `typ: JWT` and an `scp` list (configure your validator for both).
- Scope says what kind of access a client has; it never says which records a user may touch.

## Common misconceptions

- **"A valid signature means the request is allowed."** It means the authorization server issued the token. Audience, scope, expiry and ownership are separate checks.
- **"Scopes are permissions."** A scope is what the user let the client do in general; whether Asha may read Ravi's reports is the API's decision.
- **"401 and 403 are interchangeable."** Clients react differently: 401 `invalid_token` means get a new token; 403 `insufficient_scope` means the same token will never work.
- **"Putting the token in the URL is fine over HTTPS."** TLS protects the wire, not access logs, proxies, browser history or `Referer` headers.
- **"The gateway validated it, so the service does not need to."** Only if the service is unreachable except through the gateway, and even then object-level authorization stays in the service.

## Self-check questions

1. Which three methods does RFC 6750 define for sending a bearer token, and which should an API accept?
2. Why did the API answer the URL-token request with a bare 401 and no error code?
3. The billing token was active and issued by the same Hydra for the same user. Why was it rejected, and what attack does that prevent?
4. What is the difference between the 403 for `POST /reports` and the 403 for Ravi's reports?
5. Why might a strict RFC 9068 library reject every Hydra JWT access token, and what are the two ways out?
6. After revocation, why did the opaque token fail six seconds later while the JWT still worked?

> [!success]- Answers
> 1. The `Authorization: Bearer` header, the form-encoded body parameter, and the URI query parameter. An API should accept only the header: the body method is limited to special browser cases and the query method leaks tokens into logs (RFC 6750 §2, RFC 9700 §4.3.2).
> 2. The API does not support the URL method, so the request carried no usable credentials; RFC 6750 §3.1 says that in that case the server "SHOULD NOT include an error code or other error information".
> 3. Its `aud` was `https://billing.example.com`, not `https://api.example.com`. The audience check stops a token issued for, and possibly leaked by, one API from being replayed at another (RFC 9700 §2.3, §4.10.2).
> 4. The first is OAuth: the token lacks the `reports:write` scope, so the API returns `insufficient_scope` with the needed scope in `WWW-Authenticate`. The second is the API's own object-level rule: the token is fine, but `asha` is not the owner of Ravi's reports.
> 5. RFC 9068 requires `typ` to be `at+jwt` or `application/at+jwt`, and Hydra v26.2.0 sets `typ: JWT`. Configure the library to accept `JWT` for Hydra's issuer, or use opaque tokens with introspection.
> 6. The API cached the opaque token's introspection result for 5 seconds; after the cache expired it asked Hydra again and learned the token was inactive. The JWT is validated locally against the key set and its own `exp`, so revocation at Hydra never reaches it.

## Exercises

1. Add a `typ` check to `viaJWT` that accepts `at+jwt`, `application/at+jwt` and, for Hydra's issuer only, `JWT`. Then change Hydra's `strategies.jwt.scope_claim` to `string` and make the API read `scope` instead of `scp`.
2. Make the introspection call time out after 500 ms and decide what the API does when Hydra is down: fail closed for writes, and serve cached reads? Write down the trade-off.
3. Replace the in-memory owner check with a Keto check (`reports:asha#owner@asha`) once you have done [[Lab 10 - Multi-Tenant Authorization in Keto]].
4. Register a fourth client with `audience: ["https://api.example.com", "https://billing.example.com"]` and request both. Which APIs accept the token? What does RFC 9700 §2.3 say about this trade-off?
5. Put Oathkeeper in front of the API with the `oauth2_introspection` authenticator and `target_audience` set ([[Lab 11 - Protecting an API with Oathkeeper]]), remove the audience check from the API, and decide whether that is safe in your network.

## What changed in your mental model?

Before: an API "validates the token" and is done. After: validation is a sequence of separate checks, each answering a different question (is it real, is it an access token, is it from our issuer, is it for me, is it current, does it allow this kind of operation), followed by the API's own decision about the specific record. You now read any API's authentication middleware looking for the missing audience check first, and you treat a token in a URL as already leaked.

## Can you explain this to a teammate?

A teammate's new service checks the JWT signature and `exp`, then reads `sub` and returns the user's data. In two minutes, using the billing-token and Ravi's-reports lines of the demo, explain which two checks are missing and what an attacker could do without each.

## Red-team this design

> A mobile app calls `api.example.com/v1/statement?access_token=...` because "headers are hard in our HTTP library". The API validates JWT signatures with a JWKS fetched once at start-up, checks `exp`, and reads the account number from the URL path. All internal APIs share the audience `internal`. Failed validations return 500 with the exception message. The API logs full request URLs to a log service the whole engineering team can read.

What can go wrong?

> [!success]- Discussion
> - **Token in the URL:** it lands in the API's access logs, the log service, any proxy logs and crash reports; everyone who can read logs can act as any user (RFC 6750 §2.3, §5.3; RFC 9700 §4.3.2).
> - **JWKS fetched once:** after Hydra rotates keys, every new token fails with "unknown key" until restart; and without refetch logic, the team will be tempted to disable signature checks.
> - **No audience distinction:** with one shared `internal` audience, a token for any internal API works at every other one.
> - **Account number from the path without an ownership check:** any valid token reads any account's statement.
> - **500 with exception text:** wrong status for clients (no 401 to trigger a refresh), and the message may leak internals.
> - **Better design:** `Authorization: Bearer` only; JWKS cache with refetch on unknown `kid`; one audience per API; object-level check that the account belongs to `sub`; 401 `invalid_token` / 403 `insufficient_scope` with `WWW-Authenticate`; logs with token hashes, never tokens.

## Common interview and system-design question

*"Walk me through what your API does with an incoming bearer token."* A strong answer lists the checks in order: extract from the `Authorization` header only; validate (signature against a cached JWKS with pinned algorithms, or introspection with a short `exp`-bounded cache); confirm it is an access token from the expected issuer, addressed to this API, and unexpired; check scope for the operation; then apply object-level authorization using `sub`. It explains `WWW-Authenticate` responses and the 401/403 distinction, and it weighs introspection against local validation for revocation, latency and availability. Strong candidates mention audience as the defence against token replay across APIs, never logging tokens, and sender-constrained tokens as the next step.

## What to build next

Do exercise 1: making the API accept Hydra's real JWT shape while still enforcing `typ` is the kind of small, precise change that separates a working integration from a secure one. Then read [[11 - Legacy Grants - Implicit and Password]], which shows what happens when tokens are delivered the wrong way in the first place.

**Next:** [[11 - Legacy Grants - Implicit and Password]]
