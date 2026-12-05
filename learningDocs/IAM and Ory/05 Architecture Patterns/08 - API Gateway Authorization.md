#iam-ory #patterns #keto

# API gateway authorization

> [!abstract] What you will learn
> - What a gateway in front of your APIs should decide (who is calling, coarse access per route) and what it must leave to the services (object-level decisions), and why "the gateway checks, so the service does not" fails.
> - Three ways to build the gateway layer with open-source parts: Envoy Gateway alone, Envoy Gateway with Ory Oathkeeper as its external authorizer, or Oathkeeper as the proxy, with pros, cons and trade-offs.
> - The actors, trust boundaries and the exact request flow through Envoy's `ext_authz` filter, Oathkeeper, Kratos and Keto, including which headers cross each hop and which must never cross.
> - How token injection (Oathkeeper's `id_token` mutator) lets a service trust exactly one issuer, whatever the client used.
> - What a captured run against Envoy v1.39.1 and Ory v26.2.0 shows: forged forwarding headers blocked and caught twice, a JSON-injection path refused, services refusing direct calls, and both Keto and Oathkeeper outages failing closed (with a retry behaviour in Oathkeeper you should know about).
> - Failure modes with safe fallbacks, an implementation checklist and a security review checklist.

## The problem

Once there are several APIs behind one hostname, every one of them must authenticate the caller and decide what the caller may do. Repeating that in each service invites drift: one service checks `exp`, another forgets; one accepts Kratos sessions, another only tokens. An API gateway, the reverse proxy that every request passes through, is the natural place to do the repetitive part once.

The danger is the opposite mistake: making the gateway the only place that decides. A gateway sees a method, a host, a path and some headers. It does not know which database row `/docs/q3-plan` is, whether `POST /docs/q3-plan/viewers` is a share or an edit, or what a background job does with a message. And anything that reaches a service without passing the gateway (another pod, a misrouted request, a debugging port) is unprotected if the service trusts the network.

This pattern puts authentication and coarse authorization at the gateway, makes the gateway hand the service a credential the service verifies itself, and keeps object-level decisions in the service ([[09 - Integrating Keto into Apps and Gateways]]).

## Architecture

```mermaid
flowchart LR
    subgraph Internet["Internet (untrusted)"]
        C["Client: browser, app, partner, CLI"]
    end
    subgraph Edge["Gateway zone"]
        EG["Envoy Gateway v1.9.1: TLS, routing, SecurityPolicy extAuth"]
        OK["Oathkeeper v26.2.0 decision API :4456: rules, authenticators, authorizers, id_token mutator"]
    end
    subgraph IdZone["Identity and authorization zone, private"]
        KR["Kratos public: whoami"]
        HY["Hydra admin: introspection"]
        KE["Keto read: check"]
    end
    subgraph Svc["Service zone, reachable only from the gateway"]
        API["docs API: verifies Oathkeeper JWT, checks Keto per object"]
    end
    C -->|"HTTPS"| EG
    EG -->|"ext_authz: Host, method, path, Authorization, listed headers"| OK
    OK --> KR
    OK -.-> HY
    OK --> KE
    OK -->|"200 plus Authorization: Bearer JWT signed by Oathkeeper"| EG
    EG -->|"request with Oathkeeper JWT"| API
    API -->|"own object-level check"| KE
    API -.->|"fetch JWKS, cached"| OK
```

The gateway is two components. **Envoy Gateway** is the Kubernetes Gateway API implementation the homelab already runs; it terminates TLS, routes, and through a `SecurityPolicy` with `extAuth` asks an external service about every request ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]). **Oathkeeper** in decision mode is that external service: it matches the request against its rules, authenticates the caller (a Kratos session, a Hydra token, a JSON Web Token or JWT), optionally authorizes with Keto, and answers `200` with headers for the upstream or an error ([[01 - What Oathkeeper Is]]).

The service at the end trusts neither the network nor headers. It accepts a request only with a short-lived JWT signed by Oathkeeper for its audience, and it makes the object-level decision itself.

### Three ways to build the gateway layer

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Envoy Gateway alone | `SecurityPolicy` `jwt` (validate access tokens against a JSON Web Key Set, JWKS) plus `authorization` (claims, scopes), or `oidc` for browser login | No extra component; configuration is Kubernetes resources validated by the API server | No Kratos sessions, no introspection of opaque tokens, no Keto; Envoy Gateway's `jwt` provider cannot require `exp` ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]); forwards the client's token to services |
| B. Envoy Gateway plus Oathkeeper via `extAuth` (this pattern's demo) | Envoy asks Oathkeeper's `/decisions`; Oathkeeper authenticates, authorizes, mints a token | Kratos sessions, introspection, Keto, token injection; routing and TLS stay in the gateway you run | One more Deployment and rules file; header lists on both sides must be exactly right (section 3 below) |
| C. Oathkeeper as the proxy | Oathkeeper's proxy port forwards to upstreams itself | One component when there is no other gateway | Second proxy hop if a gateway exists anyway; Oathkeeper is not a full ingress (no Gateway API, no TLS automation) |

Which option to adopt is a decision for whoever owns the platform. For the homelab, which already runs Envoy Gateway, the choice is between A and B per route; [[08 - Login Wall for vmui and VictoriaLogs]] and the capstone develop it.

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Client (Asha's browser, a partner, a CLI) | Sends credentials | Nothing | Any header it sets, including `Authorization` claims, `X-User-Id` and `X-Forwarded-*` |
| Envoy (gateway) | TLS, routing, `ext_authz` | Forwarding only the headers it is told to, and failing closed | Deciding identity: it relays Oathkeeper's answer |
| Oathkeeper | Rule matching, authentication, coarse authorization, token minting | Its decision and the token it signs | Deriving the real URL: its decision API takes `X-Forwarded-Method`, `-Proto`, `-Host` and `-Uri` at face value (`ServeHTTP` in `api/decision.go`) |
| Kratos, Hydra | Answer "who is this" for sessions and opaque tokens | Session and token validity | Being reachable from outside: Hydra's admin API (introspection) and Kratos's admin API have no authentication |
| Keto | Answers checks | The decision for the question it is asked | Authenticating callers; the question is only as good as the template that built it ([[09 - Integrating Keto into Apps and Gateways]]) |
| Service | Business logic, object-level authorization | Its own decisions | Being reachable only through the gateway: it verifies a token anyway |
| Mallory (attacker) | Outside client, or a pod inside the cluster | Nothing | |

Four trust boundaries:

1. **Internet to gateway.** All input is hostile. The gateway strips or never forwards headers that downstream components treat as facts.
2. **Envoy to Oathkeeper.** Oathkeeper believes whatever Envoy forwards. The `headersToExtAuth` list (`allowed_headers` in Envoy) is therefore an access-control setting: listing `x-forwarded-uri` lets the client choose which rule Oathkeeper evaluates ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]; section 3 below).
3. **Gateway to service.** The service must not assume "if it reached me, the gateway approved it". It accepts only a token signed by Oathkeeper, for its own audience, with a short `exp`.
4. **Gateway and service to the identity zone.** Oathkeeper calls Kratos's public `whoami`, Hydra's unauthenticated admin introspection endpoint and Keto's unauthenticated read port. These live on a private network that only the gateway and services can reach.

## Request flow

```mermaid
sequenceDiagram
    participant C as Client (Asha)
    participant E as Envoy
    participant O as Oathkeeper /decisions
    participant K as Kratos
    participant P as Keto
    participant S as docs API
    C->>E: GET /docs/q3-plan, Authorization: Bearer Kratos session token
    E->>O: GET /decisions/docs/q3-plan, Host api.example.com, Authorization (only listed headers)
    O->>K: GET /sessions/whoami, Authorization
    K-->>O: 200 identity.id
    O->>P: POST /relation-tuples/check Doc q3-plan view, subject User id (payload built with toJson)
    P-->>O: 200 allowed
    O-->>E: 200, Authorization: Bearer JWT (iss gateway, sub id, aud docs-api, 60 s)
    Note over E: allowed_upstream_headers: authorization replaces the client's header
    E->>S: GET /docs/q3-plan, Authorization: Bearer Oathkeeper JWT
    S->>S: verify signature, iss, aud, exp
    S->>P: own check (view, or share for POST /viewers)
    P-->>S: 200 allowed
    S-->>C: 200 document
```

Four details make this flow safe:

- **Envoy sends Oathkeeper only listed headers.** Envoy Gateway's default for HTTP `extAuth` is `Host`, method, path, `Content-Length` and `Authorization`; add `cookie` for Kratos browser sessions and `accept` if Oathkeeper should redirect browsers to login, never `x-forwarded-*`.
- **Oathkeeper's answer replaces the client's credential.** The rule's `id_token` mutator signs a JWT and sets it as `Authorization`; Envoy's `allowed_upstream_headers` (Envoy Gateway's `headersToBackend`) copies it over the client's header (Envoy Gateway's API reference for `headersToBackend`: "Note that coexisting headers will be overridden.", `api/v1alpha1/ext_auth_types.go` at v1.9.1). The client's Kratos token never reaches the service.
- **The Keto payload is built with `toJson` and the capture group is strict.** Otherwise a path segment can rewrite the question ([[09 - Integrating Keto into Apps and Gateways]]).
- **The service checks again.** The gateway's `docs-share` rule only requires a signed-in caller; the service decides whether this caller may share this document.

## Where each decision lives

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| Which rule applies | Oathkeeper | `match.url` regex or glob against host and path, plus method | Strict capture groups; Oathkeeper matches the decoded path |
| Who is calling (authentication) | Oathkeeper, asking Kratos or Hydra; or verifying a JWT locally | `bearer_token` or `cookie_session` (Kratos), `oauth2_introspection` (Hydra), `jwt` | The `jwt` authenticator checks `iss` and `aud` only when `trusted_issuers` and `target_audience` are set, treats `exp` as optional and never checks `typ` ([[03 - Edge Authentication Patterns]]) |
| Coarse authorization (signed in, has scope, member of tenant, may view this ID) | Oathkeeper | `allow`, `deny`, scope checks, `remote_json` to Keto | Only what the URL reveals |
| Object-level authorization (may share, may delete, row filters) | **Service** | Keto check per route, batch checks for lists | The gateway cannot see the object or the action precisely |
| What identity the service sees | Oathkeeper's `id_token` mutator | JWT: `iss`, `sub`, `aud`, `exp`, `iat`, `jti`, claims from a template | One issuer and one key set for every service |
| Session validity, token revocation | Kratos, Hydra | `whoami`, introspection (optionally cached in Oathkeeper) | A cache delays revocation by its TTL ([[03 - Edge Authentication Patterns]]) |
| TLS, routing, rate limits | Envoy Gateway | Gateway API resources and policies | Fail-closed `extAuth` (`failOpen: false`, the default) |

> [!info] Standard versus implementation
> Nothing here is a protocol between gateway and authorizer. Envoy's `ext_authz` contract, Envoy Gateway's `SecurityPolicy`, Oathkeeper's decision API, its `X-Forwarded-*` handling and its rule language are each product-specific. The standards involved are only at the edges: bearer tokens ([[10 - Calling APIs with Access Tokens]]), token introspection ([[09 - Introspection and Revocation]]) and JWT validation ([[13 - JWT Validation and Attacks]]).

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| Oathkeeper rules file | Which routes need which authenticator and authorizer | Changing a rule to `anonymous` and `allow` opens a route | Git review; mount read-only; test rules with the decision API in CI (continuous integration) |
| Oathkeeper `id_token` key set (`jwks_url`) | The private key that signs tokens for services | Forge any identity for every service | Secret store; Oathkeeper publishes only the public half at `/.well-known/jwks.json` ([[03 - Edge Authentication Patterns]]) |
| Oathkeeper caches | Minted tokens (reused until less than a tenth of their lifetime remains), optional introspection results | Stale identities after revocation | Short `ttl`; introspection cache with an explicit `ttl` |
| Envoy Gateway secrets (for `oidc`) | OAuth client secret, HMAC and token-encryption keys | Session forgery at the gateway | Kubernetes Secrets with tight RBAC |
| Client credentials | Kratos session tokens or cookies, Hydra tokens | Full user access until expiry | Never forwarded to services in this pattern; the service sees only the 60-second Oathkeeper JWT |

## Verifying the pattern

The verification script runs the whole chain on 127.0.0.1: Kratos v26.2.0 (binary built from the tag, in-memory database), Keto v26.2.0 with the `Doc` model from [[09 - Integrating Keto into Apps and Gateways]], Oathkeeper v26.2.0 in decision mode, Envoy v1.39.1 (the proxy image Envoy Gateway v1.9.1 ships) with a hand-written configuration equivalent to a `SecurityPolicy` with `extAuth`, and a Go service. Files: `demos/05-patterns/08-gateway-authz/`.

Envoy has two listeners, identical except for the header list sent to Oathkeeper:

| Port | Listener | `allowed_headers` (Envoy Gateway: `headersToExtAuth`) |
|---|---|---|
| 23430 | `gateway` | `authorization` |
| 23431 | `gateway_lax` | `authorization`, `x-forwarded-uri` (the mistake) |

Both set `allowed_upstream_headers: [authorization]` (`headersToBackend`), `failure_mode_allow: false` and a 2-second timeout. Oathkeeper's rules:

```yaml
- id: docs-read
  match: {url: "http://api.example.com/docs/<[a-zA-Z0-9-]+>", methods: [GET]}
  authenticators: [{handler: bearer_token}]
  authorizer:
    handler: remote_json
    config:
      remote: http://127.0.0.1:23422/relation-tuples/check
      payload: '{"namespace":"Doc","object":{{ printIndex .MatchContext.RegexpCaptureGroups 0 | toJson }},"relation":"view","subject_set":{"namespace":"User","object":{{ .Subject | toJson }},"relation":""}}'
  mutators: [{handler: id_token}]
- id: docs-share
  match: {url: "http://api.example.com/docs/<[a-zA-Z0-9-]+>/viewers", methods: [POST]}
  authenticators: [{handler: bearer_token}]
  authorizer: {handler: allow}
  mutators: [{handler: id_token}]
- id: public
  match: {url: "http://api.example.com/public/<[a-z]+>", methods: [GET]}
  authenticators: [{handler: anonymous}]
  authorizer: {handler: allow}
  mutators: [{handler: id_token}]
```

`bearer_token` sends the client's token to Kratos's `/sessions/whoami` with `preserve_path: true`, without which Oathkeeper replaces the path and every request fails ([[09 - Integrating Keto into Apps and Gateways]]). The `id_token` mutator signs with a key generated at run time (`oathkeeper credentials generate --alg RS256`), `issuer_url: https://gateway.example.com/`, `ttl: 60s` and the claim `aud: ["docs-api"]`. Every rule mints a token, including the public one (subject `guest`), so the service never has to distinguish "no token because public" from "no token because someone bypassed the gateway".

The service (`upstream/main.go`, Go standard library) verifies the RS256 signature against Oathkeeper's published key set, `iss`, `aud` containing `docs-api` and a future `exp`, then makes its own Keto check: `view` for `GET /docs/{id}`, `share` for `POST /docs/{id}/viewers` (then writes the viewer relationship). Keto errors become `503`.

> [!warning] Toy code
> The service fetches the key set on every request, supports only RS256 and keeps no audit log. A real service caches keys by `kid` and uses a maintained JWT library ([[13 - JWT Validation and Attacks]]).

Run it with `demos/05-patterns/08-gateway-authz/run.sh` (Docker, or Podman with `DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock`; `ORY_BIN` points at the directory with the `kratos` binary). Asha owns `q3-plan`, Ravi may view it, Priya and Mallory have no relationship. Each user logs in through Kratos's API flow and calls the gateway with the session token.

Captured on 2026-11-29 with Kratos, Keto and Oathkeeper v26.2.0, Envoy v1.39.1, Go 1.27.4, containers under Podman 5.4.2:

```text
Kratos, Keto, Oathkeeper v26.2.0; Envoy v1.39.1 (identity IDs and session tokens are random per run)
relationships: Doc:q3-plan owners asha (201), viewers ravi (201)

== 1. Through the gateway: Kratos session token in, Keto check at the gateway, Oathkeeper JWT to the service
asha    GET /docs/q3-plan                                  -> upstream: GET /docs/q3-plan sub=<asha>, own Keto check view: allowed [HTTP 200]
ravi    GET /docs/q3-plan                                  -> upstream: GET /docs/q3-plan sub=<ravi>, own Keto check view: allowed [HTTP 200]
mallory GET /docs/q3-plan                                  -> {"error":{"code":403,"status":"Forbidden","message":"The requested action was forbidden"}} [HTTP 403]
no token GET /docs/q3-plan                                 -> {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorized"}} [HTTP 401]
no token GET /public/hello                                 -> upstream: GET /public/hello sub=guest [HTTP 200]

== 2. Coarse at the gateway (signed in), fine in the service (share = owners only)
ravi    POST /docs/q3-plan/viewers {priya}                 -> upstream: POST /docs/q3-plan/viewers sub=<ravi>, own Keto check share: denied [HTTP 403]
asha    POST /docs/q3-plan/viewers {priya}                 -> upstream: POST /docs/q3-plan/viewers sub=<asha>, own Keto check share: allowed, viewer <priya> added [HTTP 201]
priya   GET /docs/q3-plan                                  -> upstream: GET /docs/q3-plan sub=<priya>, own Keto check view: allowed [HTTP 200]

== 3. Bypass attempts
mallory JSON fragment in the document ID                   -> {"error":{"code":404,"status":"Not Found","message":"The requested resource could not be found"}} [HTTP 404]
mallory X-Forwarded-Uri: /public/hello, gateway            -> {"error":{"code":401,"status":"Unauthorized","message":"The request could not be authorized"}} [HTTP 401]
mallory X-Forwarded-Uri: /public/hello, gateway_lax        -> upstream: GET /docs/q3-plan sub=guest, own Keto check view: denied [HTTP 403]
asha's Kratos token sent straight to the service           -> upstream: GET /docs/q3-plan rejected: not a JWT [HTTP 401]
mallory's unsigned JWT naming asha, straight to the service -> upstream: GET /docs/q3-plan rejected: unknown key or algorithm [HTTP 401]

== 4. What the gateway decided (Oathkeeper's log: granted, the URL it evaluated)
  granted=True  http://api.example.com/docs/q3-plan
  granted=True  http://api.example.com/docs/q3-plan
  granted=False http://api.example.com/docs/q3-plan
  granted=False http://api.example.com/docs/q3-plan
  granted=True  http://api.example.com/public/hello
  granted=True  http://api.example.com/docs/q3-plan/viewers
  granted=True  http://api.example.com/docs/q3-plan/viewers
  granted=True  http://api.example.com/docs/q3-plan
  granted=False http://api.example.com/docs/q3-plan%22,%22subject_set%22:%7B%22namespace%22:%22User%22,%22object%22:%22<asha>%22,%22relation%22:%22%22%7D,%22x%22:%22
  granted=False http://api.example.com/docs/q3-plan
  granted=True  http://api.example.com/public/hello

== 5. Dependencies down
Keto stopped:       asha GET /docs/q3-plan                 ->  [HTTP 403]
  oathkeeper: msg='The authorization handler encountered an error' status=None error='Post "http://127.0.0.1:23422/relation-tuples/check": context canceled'
  oathkeeper: msg='Access request denied' status=None error='Post "http://127.0.0.1:23422/relation-tuples/check": context canceled'
  oathkeeper: msg='An error occurred while handling a request' status=None error='An internal server error occurred, please contact the system administrator'
  oathkeeper: msg='completed handling request' status=499 error=''
Keto stopped: Oathkeeper /decisions called directly        -> HTTP 500 after 4 s
Oathkeeper stopped: asha GET /docs/q3-plan                 ->  [HTTP 403]
```

### Reading the output

- **Section 1, the happy path and its refusals.** Asha and Ravi reached the service, which saw only Oathkeeper's JWT (`sub` is their Kratos identity ID) and allowed them again in its own check. Mallory was refused at the gateway by Keto (`403` from Oathkeeper, relayed by Envoy), and a request without a token was refused with `401` before any Keto call. The public route reached the service with a minted `guest` token.
- **Section 2, defence in depth by design.** The gateway's `docs-share` rule let Ravi through because he is signed in. The service asked Keto for `share` and refused him: only owners share. Asha's share succeeded and Priya could read at once. A gateway-only design would have needed a rule that knows `POST …/viewers` means `share`, and would still not see the body.
- **Section 3, the bypasses.** The JSON fragment from [[09 - Integrating Keto into Apps and Gateways]] did not match the strict capture group (`404`, line 9 of the log). On the correct listener Envoy dropped Mallory's `X-Forwarded-Uri`, so Oathkeeper evaluated `/docs/q3-plan` and refused her (`401`). On `gateway_lax`, Oathkeeper evaluated `/public/hello` instead (last log line, `granted=True`) and Envoy forwarded her request for `/docs/q3-plan`: **the gateway was bypassed**, exactly as in [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]. The service still refused her, because the token it received named `guest` and its own Keto check denied. The last two lines call the service directly: Asha's valid Kratos token is not a credential there, and an unsigned JWT that claims to be Asha has no key the service knows.
- **Section 4, the evidence.** Oathkeeper's log records the URL it evaluated, not the one the client requested. That difference is the detection signal for forwarding-header abuse: compare it with Envoy's access log.
- **Section 5, outages.** With Keto stopped, Envoy answered `403` (its `status_on_error` default) and the service was never called. Oathkeeper's own log shows why it did not answer sooner: it was still trying to reach Keto when Envoy's 2-second timeout cancelled the request (`499`). Called directly, Oathkeeper needed 4 seconds to give up and answer `500`. The cause is in `AuthorizerRemoteJSON.Config` (`pipeline/authz/remote_json.go`): it builds a retrying client from ory/x's `NewResilientClient` (up to 4 retries, at least 1 second between them), with `retry.give_up_after` (default `1s`) as the maximum wait between retries, and it converts `retry.max_delay` (default `100ms`) with `time.Millisecond * duration`, which turns 100 ms into a per-attempt timeout of about 28 hours. Set Envoy's `extAuth` timeout deliberately; it, not Oathkeeper, bounds how long a request waits when Keto hangs. With Oathkeeper stopped, Envoy also failed closed with `403`.

The second run produced identical output: identity IDs and tokens are random but replaced by names, and the 4-second figure is rounded.

> [!question] Verify against current documentation
> The `remote_json` retry behaviour is read from the v26.2.0 source and measured once with a refused connection. Check the version you run before relying on either the retries or the timeout.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Oathkeeper down | Every protected route fails | Envoy `failOpen: false` (default): `403`, or `statusOnError: 503` to make outages visible; run two or more replicas | `failOpen: true` |
| Kratos or Hydra down | Oathkeeper cannot authenticate; `5xx` relayed or turned into `statusOnError` | Same; public routes keep working | Treating authentication errors as `guest` |
| Keto down or hanging | Requests wait for the `extAuth` timeout, then fail (section 5) | A short `extAuth` timeout (Envoy Gateway's default is 10 s); service-side checks fail closed with `503` | Relying on Oathkeeper's `remote_json` timeout |
| `x-forwarded-*` in `headersToExtAuth` | Clients pick which rule is evaluated (section 3) | Never list them; the service's own check is the backstop | Assuming Oathkeeper reconstructs the URL itself |
| Rule with `noop` or `header` mutator on some routes | Client-supplied identity headers reach the service | `id_token` on every rule; services read identity only from the verified token | Header-based identity behind a gateway that sets the header on some routes only ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]) |
| `remote_json` against `/relation-tuples/check/openapi` | Everyone is allowed | Use `/relation-tuples/check` (`403` on deny) | Reading the body: `remote_json` looks only at the status |
| Payload templated without `toJson`, permissive regex | Privilege escalation by JSON injection | `toJson` on every value, strict capture groups ([[09 - Integrating Keto into Apps and Gateways]]) | `"{{ printIndex ... }}"` between quotes |
| `jwt` authenticator with keys only | ID tokens, tokens without `exp` and tokens for other audiences accepted ([[03 - Edge Authentication Patterns]]) | Set `trusted_issuers`, `target_audience`, `allowed_algorithms`, `required_scope` on every rule | Trusting the key set alone |
| Service reachable without the gateway | Direct calls | Service accepts only Oathkeeper JWTs (section 3); NetworkPolicy admits only the gateway | Trusting the network |
| Introspection cache too long | Revoked tokens keep working | Short explicit `ttl`, or no cache for sensitive routes | A cache without `ttl` |

## Implementation checklist

- [ ] Option chosen per route (Envoy Gateway alone, Envoy Gateway plus Oathkeeper, Oathkeeper proxy) and written down with the reason.
- [ ] `SecurityPolicy` `extAuth`: `headersToExtAuth` lists `authorization`, plus `cookie` for Kratos browser sessions and `accept` for login redirects, and nothing named `x-forwarded-*`; `headersToBackend` lists `authorization`; `failOpen: false`; `timeout` chosen; `statusOnError` chosen.
- [ ] Oathkeeper's decision API and its Kubernetes Service are reachable only from the gateway (NetworkPolicy; `ReferenceGrant` only for the gateway's namespace).
- [ ] Every rule has an explicit method list, a strict capture group and an `id_token` mutator; no rule uses `noop`.
- [ ] `bearer_token` and `cookie_session` have `preserve_path: true`; `jwt` rules set `trusted_issuers`, `target_audience`, `allowed_algorithms` and `required_scope`.
- [ ] `remote_json` targets `/relation-tuples/check`, interpolates every value with `toJson`, and the Keto read port is private.
- [ ] The `id_token` signing key lives in a secret store and has a rotation plan; `ttl` is short (seconds to a few minutes) and each service's `aud` is distinct.
- [ ] Every service verifies the Oathkeeper JWT (signature, `iss`, `aud`, `exp`) on every request and makes its own object-level decisions.
- [ ] Services are reachable only from the gateway (NetworkPolicy), as a second layer behind token verification.
- [ ] Rules are tested in CI against Oathkeeper's `/decisions` with allowed and denied cases, including forged forwarding headers.
- [ ] Envoy's access log and Oathkeeper's decision log are both collected, with request IDs to join them.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| No `x-forwarded-*` reaches Oathkeeper from clients | Send `X-Forwarded-Uri: /public/...` to a protected route; it must be refused, and Oathkeeper's log must show the real path | Section 3: rule selection by the client |
| Gateway fails closed | Stop Oathkeeper and Keto in staging; protected routes must not answer `200` | Section 5 |
| `extAuth` timeout bounded | Point a test rule at a server that accepts and never answers; measure | Oathkeeper's `remote_json` per-attempt timeout is effectively unbounded in v26.2.0 |
| Services refuse direct calls | Call a service's ClusterIP with a valid user token, and with an unsigned JWT; both `401` | Section 3 |
| Client credentials do not reach services | Log the `Authorization` header's issuer at a test service | The service should see only Oathkeeper's tokens |
| Every rule mints a token | Grep the rules for `noop` and `header` | Forged identity headers pass on routes that set none |
| Payload templates escaped | Grep for `"{{` in `payload` strings | JSON injection |
| `jwt` rules complete | Each has issuers, audience, algorithms and scope | ID tokens and expiry-less tokens accepted |
| Object-level checks in services | Two-user test against every object route, through the gateway | The gateway cannot see objects |
| Introspection and admin APIs private | From outside the cluster: Hydra admin, Kratos admin, Keto read and write unreachable | All four authenticate nobody |
| Signing key protected | Who can read the Secret that holds Oathkeeper's key set | Whoever holds it can be anyone to every service |

## In the homelab

The homelab runs Envoy Gateway v1.9.1 (`infrastructure/controllers/envoy-gateway.yaml` in the lab repository), so option C does not fit. For off-the-shelf tools that speak OpenID Connect (Grafana, Airflow), no gateway authorization is needed beyond TLS: they become Hydra clients ([[09 - Grafana and Airflow via OIDC]]). For vmui and VictoriaLogs, which have no login, the choice is between option A with `oidc` and Hydra, option B with `extAuth` to Oathkeeper and Kratos sessions, or a small service of your own; [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] lists pros and cons, and the decision belongs to the capstone ([[02 - Capstone Architecture Options and Trust Boundaries]]). Nothing has been applied to the cluster. Whichever option you pick, the header-list rules and the fail-closed settings above apply unchanged.

## When to use this pattern

| Situation | Use |
|---|---|
| One service that can check sessions or tokens itself | No gateway authorization layer; the service does it (pattern 01 or 02) |
| Several APIs with JWT access tokens and scope rules | Option A: Envoy Gateway `jwt` plus `authorization`, with the `exp` caveat |
| Kratos sessions or opaque Hydra tokens across many services, or Keto checks at the edge | Option B, this pattern |
| Tools with no login at all | Option A with `oidc`, or option B with `cookie_session` and a login redirect |
| A legacy service that cannot verify tokens | Option B with a `header` mutator as a stopgap, NetworkPolicy so that only the gateway reaches it, and a plan to move to `id_token` |
| Service-to-service calls inside the cluster | Workload identity and service tokens, not the edge gateway ([[06 - Internal Microservices and Service-to-Service Auth]]) |

## Key takeaways

- The gateway authenticates and makes coarse decisions; services make object-level decisions. Section 2 showed a share the gateway allowed and the service correctly refused.
- The header list Envoy sends to Oathkeeper is a security control: Oathkeeper trusts `X-Forwarded-*` as given. Never forward them from clients.
- Token injection gives services one issuer to trust and keeps client credentials away from them; every rule should mint a token, including public ones.
- Services verify the gateway's token and check again, so a gateway mistake (section 3's lax listener) is caught one hop later.
- Fail closed everywhere and set Envoy's `extAuth` timeout deliberately: in v26.2.0, Oathkeeper retried an unreachable Keto for 4 seconds and has no meaningful per-attempt timeout.
- Escape every value in `remote_json` payloads with `toJson`, use strict capture groups, and point at the Keto endpoint that answers `403`.

## Common misconceptions

- **"The gateway authorizes, so services can skip it."** The gateway sees URLs. It cannot tell a share from a view in a body, and it does not protect anything reached without it.
- **"Oathkeeper sees the real request."** In decision mode it sees what Envoy forwards, and believes `X-Forwarded-Uri`, `-Host`, `-Method` and `-Proto`.
- **"Forwarding the user's token to services is simpler and just as safe."** Every service then validates every token type the gateway accepts, and a stolen user token works against services directly. A minted token per audience narrows both.
- **"`failOpen` keeps the site up during an authorizer outage."** It keeps every protected route open to everyone.
- **"An outage of Keto produces a quick error."** Here it produced a 4-second retry loop that Envoy's timeout cut short.
- **"A JWT signed by a trusted key is a valid credential."** Not without issuer, audience and expiry checks; the `jwt` authenticator makes all three optional.

## Self-check questions

1. Why did Ravi's share request pass the gateway and fail at the service in section 2, and why is that the intended behaviour?
2. On `gateway_lax`, Mallory reached the service. What did Oathkeeper evaluate, and what stopped her?
3. What does Envoy's `allowed_upstream_headers: [authorization]` achieve in this design?
4. Why does every rule, including the public one, use the `id_token` mutator?
5. In section 5 Oathkeeper took 4 seconds to answer when Keto was down. Where does that come from, and which setting should bound waiting time instead?
6. Name three settings of Oathkeeper's `jwt` authenticator that must be set on every rule, and what each prevents.

> [!success]- Answers
> 1. The `docs-share` rule only requires a signed-in caller, because the gateway cannot tell from the URL alone whether the caller owns the document. The service checked `share` in Keto and refused. Coarse at the edge, precise in the service is the design.
> 2. Oathkeeper evaluated `/public/hello`, taken from the forwarded `X-Forwarded-Uri`, matched the public rule and minted a `guest` token. Envoy forwarded the real request for `/docs/q3-plan`. The service verified the token, saw `guest`, asked Keto, and was denied.
> 3. It copies Oathkeeper's `Authorization` header (the minted JWT) onto the upstream request, overriding the client's header, so the service never receives the client's Kratos token or a forged one.
> 4. So that the service always receives a token it can verify and never has to treat a missing token as acceptable; public routes get a `guest` subject, and any request without a valid Oathkeeper token is a bypass the service can refuse.
> 5. `remote_json` uses a retrying client (up to four retries, at least one second apart, with `give_up_after` as the maximum wait) and a per-attempt timeout computed as `time.Millisecond * max_delay`, about 28 hours by default. Envoy's `extAuth` timeout (Envoy Gateway's `timeout`, default 10 s) should bound the wait.
> 6. `trusted_issuers` (otherwise any issuer whose key is in the key sets is accepted), `target_audience` (otherwise ID tokens and tokens for other APIs pass), and `allowed_algorithms` (restricts the algorithm before key lookup); `required_scope` adds per-route scope checks. `exp` stays optional regardless, so prefer issuers that always set it.

## Exercises

1. Add a `cookie_session` rule for browsers to the demo, add `cookie` and `accept` to `allowed_headers`, configure Oathkeeper's `redirect` error handler, and confirm that a browser without a session gets a `302` to Kratos while an API client gets `401`.
2. Replace the Envoy configuration with the equivalent `SecurityPolicy` and validate it with the offline CRD check from `demos/04-ory/04-04-envoy-ext-authz/k8s/validate.sh`.
3. Write a ten-line Go server that accepts connections and never answers, point a test rule's `remote_json` at it, and measure how long Envoy and Oathkeeper each wait with `extAuth` timeouts of 2 s and 10 s.
4. Add a second service with audience `reports-api` and a rule that mints tokens for it. Show that a token minted for `docs-api` is refused by the reports service.

## What changed in your mental model?

Before: put authorization in the gateway and the services are protected. After: the gateway is a filter that authenticates, makes the decisions a URL allows, and converts every client credential into one token per service. The headers it forwards to its authorizer are a security boundary, its failure settings decide what an outage looks like, and the services still verify and decide, which is what caught the lax listener in this run.

## Can you explain this to a teammate?

A teammate proposes adding `x-forwarded-uri` and `x-forwarded-host` to `headersToExtAuth` "so Oathkeeper sees the original URL behind the CDN (content delivery network)". Using section 3 and section 4 of the run, explain in two minutes what Mallory gains, why the service still stopped her here, and what to do instead.

## Red-team this design

> All APIs sit behind Envoy Gateway with an `extAuth` policy to Oathkeeper. To support a CDN, `headersToExtAuth` includes `x-forwarded-host` and `x-forwarded-uri`. Rules use the `header` mutator to set `X-User-Id`, and services trust that header because "only the gateway can reach them". `failOpen: true` was set after an Oathkeeper outage paged the team. The `jwt` authenticator lists Hydra's key set and nothing else. Keto checks use a payload with `"object":"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}"` and a `<.+>` regex.

What can go wrong?

> [!success]- Discussion
> - **Forwarding headers:** clients choose the URL and host Oathkeeper evaluates, so any protected route can be judged by a public rule's verdict. Terminate the CDN at the gateway and never forward those headers to the authorizer.
> - **Header identity:** routes whose rule sets no `X-User-Id` pass the client's own value, and any pod that reaches a service can claim any identity. Mint tokens and verify them in services.
> - **`failOpen: true`:** the next outage opens every route to everyone. Fix availability with replicas, not by failing open.
> - **`jwt` with keys only:** Hydra ID tokens, tokens without `exp` and tokens for other audiences are accepted ([[03 - Edge Authentication Patterns]]).
> - **Unescaped payload with `<.+>`:** JSON injection rewrites the Keto question to ask about another user ([[09 - Integrating Keto into Apps and Gateways]]).
> - **No service-side checks:** each of the above goes straight to data, with nothing behind the gateway to catch it.

## Common interview and system-design question

*"How would you secure a set of microservices behind an API gateway?"* A strong answer separates edge authentication from service authorization: the gateway terminates TLS, authenticates every credential type the product accepts (sessions, OAuth tokens via introspection or JWT validation), applies coarse per-route rules, and converts the caller into a short-lived, audience-specific token that services verify. Services make object-level decisions against a policy or relationship engine and are reachable only from the gateway. It covers fail-closed behaviour and timeouts for the authorizer, the danger of trusting forwarded headers and of header-based identity, key management for the minted tokens, revocation latency from caches, and detection by comparing the URL the gateway evaluated with the URL the client requested. Strong candidates also say when not to add a gateway authorizer at all.

## What to build next

Do [[Lab 11 - Protecting an API with Oathkeeper]] to build this gateway layer step by step, then read [[09 - Migrating a Legacy Session App to Ory]], where a gateway helps move an existing application onto Kratos without changing it all at once.

**Next:** [[09 - Migrating a Legacy Session App to Ory]]
