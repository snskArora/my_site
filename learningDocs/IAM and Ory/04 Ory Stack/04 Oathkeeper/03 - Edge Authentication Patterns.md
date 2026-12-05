#iam-ory #ory-stack #oathkeeper

# Edge authentication patterns

> [!abstract] What you will learn
> - Five patterns for authenticating at the edge: cookie sessions, local JWT (JSON Web Token) verification, token introspection, header injection and token injection, and how they combine into zero-trust access to internal APIs.
> - Exactly what Oathkeeper v26.2.0's `jwt` authenticator checks and skips, confirmed live: an ID token, a token without `exp` and a token with a nonsense `typ` all passed a keys-only rule.
> - The introspection cache trade-off, captured: a revoked token kept working for the cache lifetime.
> - How one route can accept JWTs, opaque tokens and Kratos sessions, and hand the upstream a single token format it can verify.
> - Why plain identity headers are the weakest link, and what "zero trust" means for the service behind the proxy.

## The problem

Clients arrive at the edge with different credentials. Browsers carry a Kratos session cookie. Mobile apps carry a Kratos session token or a Hydra access token. Services carry client-credentials tokens, some opaque, some JWTs. Partners may send JWTs signed by someone else entirely. The upstream service should not have to understand all of them, and it should not have to trust a header that anyone on the network could set.

Each pattern below answers two questions: how does the edge check the credential, and how does the upstream learn, in a form it can trust, who is calling?

## The patterns

| Pattern | Edge checks | Cost per request | Revocation | Upstream learns identity from |
|---|---|---|---|---|
| Cookie session | Asks Kratos `/sessions/whoami` | One call to Kratos | Immediate | Headers or an Oathkeeper-signed JWT |
| Local JWT verification | Signature against a cached JWKS (JSON Web Key Set), plus claims | None (keys cached) | Not until `exp` | Same |
| Token introspection | Asks the authorization server (RFC 7662) | One call, or a cache hit | Immediate without cache; delayed by the cache lifetime with it | Same |
| Header injection | (after one of the above) sets `X-User-Id` and friends | None | n/a | Plain headers: trustworthy only on a closed network |
| Token injection | (after one of the above) signs a short JWT for the upstream | One signature, or a cache hit | The JWT's lifetime | A JWT the upstream verifies against Oathkeeper's JWKS |

The first three authenticate; the last two transmit identity. Combine one of each.

### Cookie sessions

Covered in [[01 - What Oathkeeper Is]] and [[02 - Oathkeeper Rules]]: `cookie_session` with Kratos-specific settings. It is the right pattern for browsers on one registrable domain, and it gives instant revocation because Kratos is asked every time ([[10 - Tokens vs Sessions]]).

### Local JWT verification

The `jwt` authenticator verifies a bearer JWT against keys from `jwks_urls` (fetched and cached; `jwks_ttl` defaults to `30s`). From `pipeline/authn/authenticator_jwt.go` and `credentials/verifier_default.go` (`VerifierDefault.Verify`, built on `github.com/golang-jwt/jwt/v5`):

| Check | Oathkeeper v26.2.0 |
|---|---|
| Algorithm | Must be in `allowed_algorithms` (default `RS256`), checked before the key lookup |
| `kid` | Required |
| Key | Only from `jwks_urls`; key type must match the algorithm family |
| `iss` | Only if `trusted_issuers` is set; then it must be one of them |
| `aud` | Only if `target_audience` is set; then **every** listed audience must be in the token's `aud` |
| `exp` | Checked if present, **not required** (`jwt.ParseWithClaims` is called with only `jwt.WithIssuedAt()`) |
| `iat` | Checked |
| Scope | `required_scope` against `scp`, `scope` or `scopes`, with `scope_strategy` |
| `typ` | Never checked |

RFC 9068, the JWT access token profile, says resource servers "MUST verify that the "typ" header value is "at+jwt" or "application/at+jwt" and reject tokens carrying any other value" ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)). Oathkeeper cannot, and could not usefully with Hydra anyway: Hydra v26.2.0 issues JWT access tokens with `typ: JWT` ([[11 - JWT Anatomy]]). The defence that remains is the audience: Hydra ID tokens carry the client ID as `aud`, access tokens carry the API's audience. [[13 - JWT Validation and Attacks]] read this from the source; the demo below confirms it on a running Oathkeeper.

Two semantics to remember. `target_audience: [a, b]` means the token must contain **both** `a` and `b`, not either (the loop in `Verify` fails on the first missing one). And because the `jwt` authenticator declares itself "not responsible" for tokens that are not three dot-separated parts, an opaque token falls through to the next authenticator, which lets you chain `jwt` and `oauth2_introspection` on one route.

### Token introspection

`oauth2_introspection` sends the token to an RFC 7662 introspection endpoint, such as Hydra's admin `POST /admin/oauth2/introspect` ([[09 - Introspection and Revocation]]). From `pipeline/authn/authenticator_oauth2_introspection.go`, it rejects inactive tokens, tokens whose `token_use` is not `access_token` (Hydra reports refresh tokens as `refresh_token`), expired tokens, and, if configured, wrong audiences, issuers or scopes.

The optional cache (`cache.enabled`, `cache.ttl`) stores positive results. RFC 7662 §4 spells out the trade-off: "A more aggressive cache with a longer duration will minimize network traffic and load on the introspection endpoint, but at the risk of stale information about the token. For example, the token may be revoked while the protected resource is relying on the value of the cached response to make authorization decisions. This creates a window during which a revoked token could be used at the protected resource." In Oathkeeper, a cache enabled **without** a `ttl` keeps entries until they are evicted or the token's own `exp` passes, so set a `ttl` whenever you enable it.

> [!danger] Production-critical
> Hydra's admin API, which serves introspection, has no authentication of its own in v26.2.0 ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]). Oathkeeper must reach it over an internal network; never expose the admin port so that an edge proxy elsewhere can introspect.

### Header injection

The `header` mutator sets headers such as `X-User-Id` from the session. It is simple and every framework can read headers. Its weakness is that a header is not signed: it is trustworthy only if nothing but Oathkeeper can reach the upstream, and only on routes where Oathkeeper actually sets it. A route with the `noop` mutator passes a client's own `X-User-Id` straight through.

### Token injection

The `id_token` mutator signs a JWT with Oathkeeper's own private key (`jwks_url`, a JSON Web Key Set file, URL or bucket that contains the private key) and puts it in the upstream request's `Authorization: Bearer` header, replacing whatever the client sent. Claims: `iss` (`issuer_url`), `sub` (the subject), `iat`, `nbf`, `exp` (`ttl`, default 15 minutes), a random `jti`, plus anything from the `claims` template, typically an `aud` naming the upstream (`pipeline/mutate/mutator_id_token.go`). Oathkeeper publishes the public half at `/.well-known/jwks.json` on its API port. Minted tokens are cached and reused until less than a tenth of their lifetime remains, so several requests may carry the same token and the same `jti`.

The upstream now verifies one issuer, one key set and one audience, whatever the client used. A forged header is worthless because the upstream never reads headers for identity, and a stolen Hydra token is worthless at the upstream because it is not signed by Oathkeeper.

### Zero-trust access to internal APIs

"Zero trust" here means the upstream assumes the network is hostile: it accepts a request only if it carries a credential the upstream itself verifies. Token injection gives you that, and you should still add network controls (Kubernetes network policies, or mutual TLS between proxy and upstream) so that a stolen Oathkeeper-minted token, valid for only seconds or minutes, cannot be replayed from anywhere.

```mermaid
sequenceDiagram
    participant C as Client
    participant O as Oathkeeper
    participant H as Hydra admin
    participant K as Kratos
    participant U as Upstream API
    C->>O: GET /api/reports (JWT, opaque token or Kratos cookie)
    alt JWT
        O->>O: verify against cached Hydra JWKS, iss, aud
    else opaque token
        O->>H: POST /admin/oauth2/introspect
        H-->>O: active, sub, client_id, aud
    else Kratos cookie
        O->>K: GET /sessions/whoami
        K-->>O: session JSON
    end
    O->>U: GET /api/reports, Authorization: Bearer (JWT signed by Oathkeeper, aud upstream, 60s)
    U->>O: GET /.well-known/jwks.json (cached)
    U->>U: verify signature, iss, aud, exp
    U-->>C: 200
```

## Seeing it: all five patterns against real Hydra and Kratos

The demo runs Hydra v26.2.0 (opaque access tokens by default, one client switched to JWT access tokens with the per-client `access_token_strategy: jwt`), Kratos v26.2.0, Oathkeeper v26.2.0, and a Go upstream that trusts only JWTs minted by Oathkeeper. A small Go tool, `mint`, creates a throwaway RSA key at run time, publishes its public key in `partner-jwks.json`, and signs test tokens with it. Files: `demos/04-ory/04-03-edge-patterns/`.

Tokens used:

- `JWT_AT`: Hydra JWT access token for client `svc` (client credentials, audience `https://api.example.com`, scope `reports.read`).
- `APP_IDT`: Hydra ID token from Asha's authorization-code login to client `app` (audience `app`). Login and consent are accepted through Hydra's admin API, as Kratos does in [[09 - Hydra and Kratos Together]].
- Opaque Hydra access and refresh tokens for `app`, and two opaque client-credentials tokens for client `batch`.
- `NOEXP`, `ODDTYP`, `EXPIRED`: tokens signed by the partner key: no `exp`; `typ: logout+jwt`; expired five minutes ago.

`rules.yml`, abridged (each rule also has `authorizer: allow` and `upstream: http://127.0.0.1:21524`; the first four use a `header` mutator setting `X-User-Id`):

```yaml
- id: jwt-lax          # keys only, as many examples show it
  match: {url: "http://127.0.0.1:21525/lax/<.*>", methods: [GET]}
  authenticators:
    - handler: jwt
      config:
        jwks_urls:
          - http://127.0.0.1:21522/.well-known/jwks.json
          - file:///keys/partner-jwks.json

- id: jwt-strict
  match: {url: "http://127.0.0.1:21525/strict/<.*>", methods: [GET]}
  authenticators:
    - handler: jwt
      config:
        allowed_algorithms: [RS256]
        trusted_issuers: ["http://127.0.0.1:21522/"]
        target_audience: ["https://api.example.com"]
        required_scope: [reports.read]

- id: introspect
  match: {url: "http://127.0.0.1:21525/introspect/<.*>", methods: [GET]}
  authenticators:
    - handler: oauth2_introspection
      config:
        target_audience: ["https://api.example.com"]
        trusted_issuers: ["http://127.0.0.1:21522/"]
        required_scope: [reports.read]

- id: introspect-cached
  match: {url: "http://127.0.0.1:21525/cached/<.*>", methods: [GET]}
  authenticators:
    - handler: oauth2_introspection
      config:
        target_audience: ["https://api.example.com"]
        required_scope: [reports.read]
        cache: {enabled: true, ttl: 60s}

- id: api
  match: {url: "http://127.0.0.1:21525/api/<.*>", methods: [GET]}
  authenticators:
    - handler: jwt
      config:
        allowed_algorithms: [RS256]
        trusted_issuers: ["http://127.0.0.1:21522/"]
        target_audience: ["https://api.example.com"]
    - handler: oauth2_introspection
      config:
        target_audience: ["https://api.example.com"]
    - handler: cookie_session
  mutators:
    - handler: id_token
      config:
        claims: |
          {"aud": ["upstream"],
           "email": "{{ dig "identity" "traits" "email" "" .Extra }}",
           "client_id": "{{ dig "client_id" "" .Extra }}"}

- id: legacy
  match: {url: "http://127.0.0.1:21525/legacy/<.*>", methods: [GET]}
  authenticators: [{handler: anonymous}]
  mutators: [{handler: noop}]
```

The global `oathkeeper.yml` enables `id_token` with `issuer_url: http://127.0.0.1:21525/`, `jwks_url: file:///keys/oathkeeper-jwks.json` (generated at run time with `oathkeeper credentials generate --alg RS256`) and `ttl: 60s`, and sets `scope_strategy: exact` for `jwt` and `oauth2_introspection`.

The `api` rule's claims template uses Sprig's `dig` because `.Extra` has a different shape for each authenticator. The plain form `{{ print .Extra.identity.traits.email }}` works with `cookie_session` but makes every JWT and opaque-token request fail with `500` "nil pointer evaluating interface {}.traits": with `missingkey=zero`, a missing `identity` key yields a nil value, and Go's `text/template` cannot evaluate a field of nil (a standalone `text/template` program with the same option and template returns exactly this error).

The upstream (`upstream/main.go`, Go standard library only) fetches Oathkeeper's JWKS, verifies RS256 signatures, and requires `iss` = Oathkeeper's issuer URL, `aud` containing `upstream`, and an `exp` in the future. It rejects every request to `/api/` without such a token with `401`, and it prints any `X-User-Id` header it receives but never uses it.

> [!warning] Toy code
> The upstream fetches the JWKS on every request and supports only RS256. A real service caches keys, handles rotation by `kid`, and uses a maintained JWT library ([[13 - JWT Validation and Attacks]]).

Output (Oathkeeper, Hydra and Kratos v26.2.0; Go 1.27.4; containers under Podman 5.4.2; captured 2026-11-29). Two runs were identical except for token prefixes, Asha's Kratos identity ID and Oathkeeper's key ID, which are random:

```text
== The tokens
Hydra JWT access token (svc, client_credentials): typ=JWT {'iss': 'http://127.0.0.1:21522/', 'aud': ['https://api.example.com'], 'sub': 'svc', 'scp': ['reports.read']}
Hydra ID token (app, Asha):                      typ=JWT {'iss': 'http://127.0.0.1:21522/', 'aud': ['app'], 'sub': 'asha'}
Partner-key token without exp:                    typ=JWT {'iss': 'https://partner.example.net', 'aud': 'https://partner.example.net/api', 'sub': 'mallory'}
Partner-key token with typ logout+jwt:            typ=logout+jwt
Hydra opaque tokens: ory_at_u_f... (access, app)  ory_rt_0aR... (refresh, app)  ory_at_F-f... ory_at_uCD... (access, batch)

== A. jwt authenticator, keys only (rule jwt-lax)
JWT_AT   HTTP 200 upstream: GET /lax/reports X-User-Id=svc
APP_IDT  HTTP 200 upstream: GET /lax/reports X-User-Id=asha
NOEXP    HTTP 200 upstream: GET /lax/reports X-User-Id=mallory
ODDTYP   HTTP 200 upstream: GET /lax/reports X-User-Id=mallory
EXPIRED  HTTP 401 error: token has invalid claims: token is expired
== B. jwt authenticator with trusted_issuers, target_audience, required_scope (rule jwt-strict)
JWT_AT   HTTP 200 upstream: GET /strict/reports X-User-Id=svc
APP_IDT  HTTP 401 error: Token audience [app] is not intended for target audience https://api.example.com.
NOEXP    HTTP 401 error: token is unverifiable: error while executing keyfunc: An internal server error occurred, please contact the system administrator

== C. oauth2_introspection against Hydra's admin API (rule introspect)
app access token         HTTP 200 upstream: GET /introspect/reports X-User-Id=asha
app refresh token        HTTP 403 error: Use of introspected token is not an access token but "refresh_token"
Hydra JWT access token   HTTP 200 upstream: GET /introspect/reports X-User-Id=svc
revoke batch token 1 at Hydra -> HTTP 200
revoked token, no cache  HTTP 401 error: Access token is not active
== D. the same with a 60s introspection cache (rule introspect-cached)
token 2, first use       HTTP 200 upstream: GET /cached/reports X-User-Id=batch
revoke batch token 2 at Hydra -> HTTP 200
Hydra introspection now says active=False
token 2, after revoke    HTTP 200 upstream: GET /cached/reports X-User-Id=batch

== E. one route, chain [jwt, oauth2_introspection, cookie_session], id_token mutator; the upstream verifies Oathkeeper's JWT
Hydra JWT access token   HTTP 200 upstream: GET /api/reports | verified Oathkeeper JWT: sub=svc client_id=svc ttl=60s
Hydra opaque token       HTTP 200 upstream: GET /api/reports | verified Oathkeeper JWT: sub=asha client_id=app ttl=60s
Kratos session cookie    HTTP 200 upstream: GET /api/reports X-User-Id=ravi | verified Oathkeeper JWT: sub=b72ca8b2-c925-401d-b114-5e427c87c3c8 email=asha@example.com ttl=60s

== F. header spoofing and zero trust
legacy route (noop), forged header HTTP 200 upstream: GET /legacy/reports X-User-Id=ravi
upstream called directly           HTTP 401 upstream: GET /api/reports X-User-Id=ravi | rejected by upstream: no bearer token
upstream called with Hydra's token HTTP 401 upstream: GET /api/reports | rejected by upstream: unknown key or algorithm
Oathkeeper's public key set: [('d1e7d996...', 'RS256', 'RSA', False)] (kid, alg, kty, private part published?)
```

### Reading the output

- **Part A, the live confirmation:** with only `jwks_urls`, Oathkeeper accepted a Hydra **ID token** as an API credential, a token **without `exp`** (valid forever), and a token whose `typ` says it is a logout token. Any token signed by any key in any listed key set passes, for every API behind the rule. Only the expired token failed, because `exp` is checked when present.
- **Part B:** with `trusted_issuers` and `target_audience`, the ID token failed on audience, and the partner tokens failed because their key is not in Hydra's JWKS. The JWT access token passed with its scope. Set all three options on every `jwt` rule.
- **Part C:** introspection rejected the refresh token by `token_use`, and Hydra also introspects its JWT access tokens, so the same rule accepts both formats. After revocation, the uncached rule failed on the very next request.
- **Part D, the cache:** the cached rule kept accepting a token Hydra itself already reported as inactive. With `ttl: 60s` that window is up to a minute; without a `ttl`, it lasts until the token's `exp` or cache eviction.
- **Part E:** three credential types, one route, one result: the upstream verified a 60-second JWT signed by Oathkeeper, with `sub` and either `client_id` or `email`. For the Kratos cookie request, the forged `X-User-Id: ravi` header still arrived (the `id_token` mutator does not touch `X-User-Id`), and the upstream ignored it, because it reads identity only from the verified token. Note also that the subject formats differ: `svc` (a client), `asha` (Hydra subject), a UUID (Kratos identity). Map them to one user ID space before you rely on `sub` ([[09 - Hydra and Kratos Together]]).
- **Part F:** the `noop` route delivered a forged header. The upstream refused a direct call and refused a perfectly valid Hydra token, because the only issuer it trusts is Oathkeeper. Oathkeeper published only the public half of its key (`d` absent).

## What each party trusts

| Party | Trusts | Trust ends when |
|---|---|---|
| Oathkeeper `jwt` | Every key in every `jwks_urls` entry | You add a key set for a partner to a rule meant for your own tokens |
| Oathkeeper `oauth2_introspection` | Hydra's admin API and its own cache | The cache outlives a revocation |
| Upstream with header injection | The network | Anything else can reach it, or a route uses `noop` |
| Upstream with token injection | Oathkeeper's signing key | The private key leaks (it signs identity for every upstream); rotate it like Hydra's ([[07 - Hydra JWKS and Key Rotation]]) |

## How it looks in Ory

- `jwt`: `jwks_urls` accept `http(s)://`, `file://` and bucket URLs; `jwks_ttl` (default `30s`) and `jwks_max_wait` (default `1s`) control the key cache (`spec/config.schema.json`).
- `oauth2_introspection`: `pre_authorization` lets Oathkeeper get its own client-credentials token before calling a protected introspection endpoint; `introspection_request_headers` adds headers; `cache.max_cost` bounds memory.
- `id_token`: generate keys with `oathkeeper credentials generate --alg RS256` (also `ES256`, per the command's own examples in `cmd/credentials_generate.go`). The signer uses the first private key in the first key set (`credentials/signer_default.go`), so rotation means prepending a new key, waiting for upstreams to refresh their JWKS cache, then removing the old one.
- Kratos can also turn its own sessions into JWTs with `session.whoami.tokenizer.templates` ([[10 - Tokens vs Sessions]]); the Oathkeeper `id_token` mutator does the same at the edge for every credential type.
- Hydra's JWT access tokens can be switched on per client (`access_token_strategy` on the client, `client/client.go`), as the demo did, instead of globally.

## In the homelab

The capstone plans browser access with Kratos cookies, so most homelab traffic uses the cookie-session pattern. Token injection matters where an internal service must not trust the network, for example an API reachable from several namespaces. Grafana can consume an identity header (its auth proxy mode) or OpenID Connect; if it takes a header, the Grafana Service must be reachable only from the gateway, and that is a capstone decision for you ([[02 - Capstone Architecture Options and Trust Boundaries]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| An API accepts ID tokens or partner tokens | `jwt` rule without `trusted_issuers` and `target_audience`; several key sets in one rule |
| Tokens without expiry work forever | Oathkeeper treats `exp` as optional |
| `401` for every token although audiences look right | `target_audience` lists several values and the token has only one (all are required) |
| Revoked token still accepted | Introspection cache, or `jwt` authenticator (no revocation at all) |
| `500` "nil pointer evaluating" from a mutator | Template indexes `.Extra` fields that some authenticators in the chain do not provide |
| Upstream accepts forged identity | Header injection on a reachable upstream, or a `noop` route |
| Upstream rejects Oathkeeper tokens after a key change | Oathkeeper key rotated without overlap; upstream JWKS cache stale |

## Debugging

- Decode tokens before guessing ([[02 - Inspecting and Validating Tokens Safely]]): check `iss`, `aud`, `exp`, `typ` and `kid`.
- With `verbose: true` in the JSON error handler (development only), the `jwt` authenticator returns the token's claims in `details.jwt_claims` and a reason such as "Token audience [app] is not intended for target audience".
- Introspect a token yourself against Hydra's admin API to separate "Hydra says inactive" from "Oathkeeper cached it".
- `curl http://oathkeeper-api:4456/.well-known/jwks.json` shows which key IDs upstreams should accept.

## When to use which pattern

| Situation | Pattern |
|---|---|
| Browsers on your domain | Cookie session, then header injection on a closed network or token injection |
| Many services, short-lived JWT access tokens, revocation within minutes acceptable | Local JWT verification with full claim checks |
| Revocation must be immediate (admin APIs, money) | Introspection without cache, or a very short cache |
| Mixed clients on one API | Chain `jwt`, `oauth2_introspection`, `cookie_session`; inject one token |
| Upstream in a shared or flat network | Token injection; never plain headers |
| Partner tokens signed by someone else | A separate rule (or path) with only the partner's key set, issuer and audience |

## Key takeaways

- Authenticate with sessions, JWTs or introspection; transmit identity with headers or, better, an Oathkeeper-signed token.
- Oathkeeper's `jwt` authenticator checks signature and algorithm well, but checks `iss` and `aud` only when configured, treats `exp` as optional, and never checks `typ`. The demo accepted an ID token, a token without `exp` and a logout-typed token on a keys-only rule.
- `target_audience` requires every listed audience.
- Introspection gives immediate revocation unless you cache; a cache trades load for a window in which revoked tokens work.
- Token injection makes upstreams independent of the network and of the client's credential type.
- Headers are claims, not proof; a `noop` route delivers whatever the client wrote.

## Common misconceptions

- **"A JWT that verifies is valid for my API."** Only if its issuer, audience, expiry and type are checked; Oathkeeper checks the first two only on request and the last never.
- **"Introspection always gives instant revocation."** Not with a cache.
- **"Opaque tokens can't share a route with JWTs."** The `jwt` authenticator passes non-JWT tokens to the next authenticator.
- **"If Oathkeeper sets `X-User-Id`, the client can't."** Only on routes whose mutator sets it; and only if the upstream can't be reached directly.
- **"Re-signing at the edge is pointless crypto."** It gives the upstream one issuer and audience to verify, shrinks the token's lifetime to seconds, and removes the client's original credential from the upstream request.

## Self-check questions

1. Which three claim checks does a keys-only `jwt` rule skip, and which demo token proved each?
2. Why did the partner token without `exp` fail on the strict rule even though Oathkeeper treats `exp` as optional?
3. What does `target_audience: [https://api.example.com, https://admin.example.com]` require of a token?
4. Explain part D. How long could a revoked token keep working with `cache: {enabled: true}` and no `ttl`?
5. Why did the upstream reject a valid Hydra access token in part F?
6. What does the `id_token` mutator do to the client's original `Authorization` header?

> [!success]- Answers
> 1. `aud` (the Hydra ID token with `aud: app` passed), `exp` presence (the partner token without `exp` passed), and `typ` (the `logout+jwt` token passed). `iss` is also unchecked; the partner tokens with a foreign issuer passed.
> 2. Its key was not in the strict rule's key set (only Hydra's JWKS), so signature verification failed before any claim check.
> 3. Both audiences must appear in the token's `aud`; Oathkeeper fails on the first configured audience that is missing.
> 4. The cache held the positive introspection result; Oathkeeper did not ask Hydra again within the 60-second `ttl`. Without `ttl`, entries stay until evicted or until the token's `exp` passes, so potentially the token's whole remaining lifetime.
> 5. The upstream trusts only tokens signed by Oathkeeper's key, with Oathkeeper's issuer and `aud: upstream`. A Hydra token is signed by a different key, so the `kid` was unknown.
> 6. It replaces it with `Bearer <Oathkeeper-signed JWT>`, so the upstream never receives the client's token.

## Exercises

1. Add `target_audience` to the lax rule but keep the partner key set. Mint a partner token with `aud: https://api.example.com` and see whether it passes. What else must you set?
2. Change the introspection cache `ttl` to `5s`, revoke, and measure how long the token keeps working.
3. Rotate Oathkeeper's `id_token` key without breaking the upstream: prepend a new key, wait, remove the old one. Record what the upstream does at each step.
4. Make the upstream reject tokens whose `jti` it has seen before. Then explain why that breaks with Oathkeeper's token cache, and what you would use instead.
5. Reproduce [[13 - JWT Validation and Attacks]] exercise 3 against this demo's Hydra and write the minimum rule that rejects ID tokens.

## What changed in your mental model?

Before: the edge "validates the token" and the service trusts the edge. After: there are distinct jobs. Authentication at the edge has three mechanisms with different revocation stories, and a misconfigured one silently accepts the wrong tokens. Telling the service who is calling is a separate job, and a header is the weakest way to do it. A short-lived token minted by the edge gives the service something it can check, which is what zero trust asks of every hop.

## Can you explain this to a teammate?

A teammate configured Oathkeeper with `jwks_urls: [hydra]` and says the API "only accepts Hydra tokens, so it's secure". Using part A, explain what else it accepts, and which three lines fix it.

## Red-team this design

> An API gateway rule uses the `jwt` authenticator with Hydra's JWKS and a partner's JWKS in one list, no issuer or audience checks, `oauth2_introspection` as a fallback with `cache: {enabled: true}` and no `ttl`, and the `header` mutator setting `X-User-Id` and `X-Scopes`. Internal services trust those headers and are reachable from every pod in the cluster.

What can go wrong?

> [!success]- Discussion
> - **Mixed key sets, no claim checks:** the partner can sign tokens for your API with any `sub`; Hydra ID tokens issued to any client work too; tokens without `exp` work forever.
> - **Cache without `ttl`:** revoked opaque tokens keep working until their `exp`, up to Hydra's default hour.
> - **Headers trusted by reachable services:** any pod (or a compromised one) calls services directly with `X-User-Id: ravi` and `X-Scopes: admin`.
> - **Better design:** separate rules or paths per issuer, each with its own key set, `trusted_issuers`, `target_audience` and `required_scope`; a short introspection cache `ttl`, or none for sensitive APIs; the `id_token` mutator with a per-service audience; network policies so services accept traffic only from the gateway; services verify Oathkeeper's token.

## Common interview and system-design question

*"Your gateway must accept browser sessions, mobile OAuth tokens and service tokens. How do the backend services learn who is calling?"* A strong answer separates authentication (session lookup, local JWT verification with full claim checks, introspection) from identity propagation, explains revocation for each, and proposes re-issuing a short-lived, audience-restricted token at the gateway that services verify against the gateway's JWKS. It names the introspection cache window, the audience trap with ID tokens, and why plain headers require a closed network. Strong candidates mention subject-format unification and key rotation for the gateway's signing key.

## What to build next

Do exercise 3; rotating the edge signing key without an outage is the operational skill this pattern depends on. Then read [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] to see which of these patterns a gateway can do without Oathkeeper.

**Next:** [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]
