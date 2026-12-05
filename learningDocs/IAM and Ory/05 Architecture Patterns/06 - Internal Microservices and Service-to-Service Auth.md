#iam-ory #patterns #kratos

# Internal microservices and service-to-service auth

> [!abstract] What you will learn
> - The architecture for services that call each other behind an edge gateway: who is calling (service identity), on whose behalf (user context), and may they do this (authorization of the combination), with Ory Kratos, Hydra and Oathkeeper.
> - The layers you can combine: network policy, mutual TLS (mTLS) with workload identity, OAuth 2.0 client-credentials tokens, a gateway-minted user-context token, and a permission check, with what each proves.
> - The exact request flow from Asha's app through Oathkeeper to an orders service and on to billing, and where every token is minted, checked and dropped.
> - Where each decision lives, what each component stores, and the failure modes when Hydra, the gateway or a key set is unavailable.
> - A captured run with Kratos, Hydra and Oathkeeper v26.2.0 that shows header spoofing refused, a confused deputy stopped, scope and audience enforced, and two honest limits: a stolen bearer service token still works, and a user context outlives the session it came from until it expires.
> - Implementation and security review checklists for internal service authentication.

## The problem

Asha checks out an order in PrintShop's app. The app calls the orders service; orders calls billing to charge her card; later a reports job reads billing data. Each callee has to answer three questions ([[05 - Service-to-Service Authentication Patterns]]):

1. **Who is calling?** A service, proven by something it has (a key, a certificate, a platform token), not by where the packet came from.
2. **On whose behalf?** The user whose request started the chain, proven by something the caller cannot invent.
3. **May this caller do this, for this user, to this object?** The combination, not any one part.

Getting only the first right produces the classic confused deputy: billing trusts orders, orders has broad rights, and anyone who can make orders send a request ("charge user 42") reaches billing with orders' authority. Getting only the second right produces services that accept a user's token from anyone holding it. [[07 - Threat Model - Machine-to-Machine Services]] lists the attacks; this pattern is the architecture that answers them with open-source Ory.

Ory v26.2.0 sets the constraints: Hydra issues client-credentials tokens with per-client scopes and audiences and supports `private_key_jwt` client authentication, but it implements neither token exchange (RFC 8693, [[08 - Token Exchange]]) nor sender-constrained tokens (DPoP or mTLS-bound, [[04 - Sender-Constrained Tokens - DPoP and mTLS]]). The user context therefore comes from the gateway, and binding tokens to the caller needs mTLS below them.

## Architecture

```mermaid
flowchart LR
    subgraph Client["Asha's app (untrusted)"]
        APPC["Web, mobile or SPA client with a Kratos session"]
    end
    subgraph Edge["Edge"]
        OK["Oathkeeper: authenticate session, mint user-context JWT (60 s)"]
    end
    subgraph Mesh["Service network: NetworkPolicy, optional mTLS (SPIFFE IDs)"]
        ORD["orders: accepts only the gateway's JWT"]
        BIL["billing: service token AND user context AND policy"]
        REP["reports job"]
    end
    subgraph Id["Identity services (private)"]
        KR["Kratos public: whoami"]
        HY["Hydra public: token endpoint"]
        HA["Hydra admin: introspection, clients, keys"]
    end
    APPC -->|"1 Bearer session token"| OK
    OK -->|"2 whoami"| KR
    OK -->|"3 Authorization: Bearer user-context JWT"| ORD
    ORD -->|"4 client_credentials, private_key_jwt"| HY
    ORD -->|"5 Bearer service token + X-User-Context"| BIL
    BIL -->|"6 introspect service token"| HA
    BIL -.->|"Oathkeeper JWKS"| OK
    REP -->|"own client, own scopes"| HY
    REP -.->|"denied: wrong scope"| BIL
```

Two different tokens travel on the internal hop, and they answer different questions:

| Token | Issued by | Says | Checked by |
|---|---|---|---|
| Service token | Hydra, client credentials | "This is `orders`, allowed `billing.charge`, for audience billing" | billing, through introspection or JWT (JSON Web Token) validation |
| User-context JWT | Oathkeeper's `id_token` mutator | "The gateway authenticated identity `b7ef…` (asha@example.com) for this request, for orders and billing, valid 60 seconds" | orders and billing, with the gateway's public keys |

### Layer options

| Layer | Options | What it proves | Gaps |
|---|---|---|---|
| Network | Kubernetes NetworkPolicy, no route to internal services | Only listed workloads can connect | Says nothing about who; one compromised pod is inside |
| Transport identity | mTLS with SPIFFE (Secure Production Identity Framework for Everyone) IDs from SPIRE or a mesh ([[04 - mTLS and SPIFFE]]) | The peer holds the private key for `spiffe://…/orders` | Ends at TLS-terminating proxies; no scopes; no user |
| Service credential to Hydra | A. Client secret. B. `private_key_jwt` with a registered key. C. A Kubernetes projected ServiceAccount token or CI (continuous integration) OIDC token exchanged through Hydra's JWT bearer grant ([[02 - Kubernetes ServiceAccount Tokens]], [[03 - CI and CD Workload Identity Federation]]) | The service is who it says when asking for a token | A stores a shared secret; B stores a private key per service; C needs the platform's issuer registered in Hydra |
| Service token validation at the callee | A. Introspection at Hydra's admin API. B. Local JWT validation against Hydra's JWKS (JSON Web Key Set) | A: active, revocable, detects tokens Hydra never issued. B: fast, no call per request | A: latency and a dependency; B: revocation gap until `exp` ([[07 - Threat Model - Machine-to-Machine Services]], T6 and T7) |
| User context | A. Forward the user's token. B. Token exchange (not in Hydra v26.2.0). C. Gateway-minted JWT. D. A header the caller sets | C: the gateway saw a valid session moments ago | A breaks audience restriction; D is trusting the caller blindly |
| Authorization | Code in each service; Keto checks with the user and the service as subjects ([[07 - Fine-Grained Permissions with Keto]]) | The combination is allowed | Must exist in every service that acts |

The verification runs on localhost without network policy or mTLS, so it shows what the application layers do on their own. It uses B for credentials, A for validation and C for user context.

## Actors and trust boundaries

| Actor | Trusted for | Not trusted for |
|---|---|---|
| Asha's app | Presenting her session | Anything about other users |
| Oathkeeper | Authenticating the session and stating who the user is, for a short time | Business authorization (here its authorizer is `allow`; [[08 - API Gateway Authorization]] adds checks) |
| orders | Stating that it is orders (with its key) | Stating who the user is: it only relays the gateway's statement |
| billing | Deciding charges | |
| reports | Its own read-only job | Charging anyone |
| Hydra | Issuing and introspecting service tokens | Being reachable on its admin port by services other than the ones that introspect ([[10 - Hydra Configuration, Database and Deployment]]) |
| Kratos | Session validity | |
| Mallory | Nothing; may control the client, may have compromised one service | |

Boundaries ([[11 - Trust Boundaries and Threat Modeling Basics]]):

1. **Client to edge.** Everything arriving here is attacker-controllable, including any `X-User-Id` header. The edge must strip identity headers and replace them with something it signs.
2. **Edge to services.** Services accept user identity only from the gateway's signature, never from headers or from the user's own token.
3. **Service to service.** Each hop is a separate authentication of the caller, with an audience for the callee.
4. **Services to Hydra.** The token endpoint is for every service; the admin API (introspection, client registration, private keys) is not ([[07 - Threat Model - Machine-to-Machine Services]], T5 and T6).
5. **Inside one service.** A compromised service holds whatever tokens are in its memory at that moment: its own service token and the user contexts of in-flight requests.

## Request flow

```mermaid
sequenceDiagram
    participant C as Asha's app
    participant O as Oathkeeper
    participant K as Kratos
    participant R as orders
    participant H as Hydra
    participant B as billing
    C->>O: POST /orders/checkout?order=1, Authorization: Bearer ory_st_...
    O->>K: GET /sessions/whoami (same Authorization header)
    K-->>O: 200 session, identity b7ef...
    O->>R: POST /orders/checkout, Authorization: Bearer user-context JWT
    Note over R: verify gateway signature, iss, aud orders.internal, exp
    R->>H: POST /oauth2/token client_credentials, private_key_jwt, scope billing.charge, audience billing.internal
    H-->>R: service token (5 min)
    R->>B: POST /charge {order, user}, Bearer service token, X-User-Context JWT
    B->>H: POST /admin/oauth2/introspect
    H-->>B: active, client_id orders, aud billing.internal, scope billing.charge
    Note over B: caller policy, user context aud billing.internal, body user equals context sub
    B-->>R: 200 charged
    R-->>O: 200
    O-->>C: 200
```

The gateway rule is the only public route to orders. The user's Kratos session token never reaches the services; the gateway replaces the `Authorization` header with its own JWT:

```yaml
- id: orders
  match: {url: "http://127.0.0.1:23344/orders/<.*>", methods: [POST]}
  authenticators: [{handler: bearer_token}]
  authorizer: {handler: allow}
  mutators:
    - handler: id_token
      config:
        claims: |
          {"aud": ["https://orders.internal", "https://billing.internal"],
           "email": "{{ dig "identity" "traits" "email" "" .Extra }}"}
  upstream: {url: "http://127.0.0.1:23346"}
```

The audience lists exactly the services on this call path. A user context for checkout is then useless at, say, an admin service, and a service that receives it cannot replay it elsewhere.

Billing's decision, in order (from `demos/05-patterns/06-s2s/main.go`):

1. The service token is active, its audience contains `https://billing.internal`, its scope contains `billing.charge`, and its `client_id` is in billing's caller policy for charging.
2. The user context is signed by the gateway, issued by it, addressed to billing and not expired.
3. The user named in the request body equals the context's `sub`. A caller cannot charge a different user than the one whose request it is serving.

## Where each decision lives

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| Is Asha's session valid | Kratos, asked by Oathkeeper | `whoami` with the bearer session token | Revocation takes effect at the edge immediately |
| Who the user is, for internal services | Oathkeeper | `id_token` mutator, 60-second JWT with a per-route audience | Oathkeeper checks `iss`, `aud` and `exp` of tokens it receives only when configured ([[02 - Oathkeeper Rules]]); here it mints rather than validates |
| Which service is calling | Hydra, then the callee | `private_key_jwt` at the token endpoint; `client_id` from introspection | Use distinct client IDs per service, never equal to a user ID ([[07 - Threat Model - Machine-to-Machine Services]], T10 and T12) |
| What that service may ask for | Hydra client registration | Allowed `scope` and `audience` per client | Hydra does not bind a scope to an audience ([[05 - Service-to-Service Authentication Patterns]]) |
| May this caller do this action | **Callee** | Audience, scope and caller policy | |
| May this caller act for this user | **Callee** | User context present, addressed to the callee, matching the request | The confused-deputy check |
| May the user do this to this object | Callee or Keto | Ownership, Keto check with the context's `sub` | |
| Is the caller the holder of the token | mTLS layer, if present | Peer certificate's SPIFFE ID equals the token's client | Hydra v26.2.0 cannot bind tokens to keys itself |

> [!info] Standard versus implementation
> Client credentials (RFC 6749 §4.4), `private_key_jwt` (RFC 7523, OpenID Connect Core §9), introspection (RFC 7662) and audience restriction (RFC 9700 §2.3) are standards. The user-context JWT is an Oathkeeper feature with no standard behind its format; token exchange (RFC 8693) is the standard for "a token for this user, for that service, held by this actor", and Hydra v26.2.0 does not implement it.

## Storage

| Store | Contents | Sensitivity | Protection |
|---|---|---|---|
| Each service | Its private key for `private_key_jwt` (or a platform token mounted by Kubernetes); cached service tokens | A key is the service's identity until removed from Hydra | Kubernetes secret or, better, platform tokens with no stored key; rotate with two registered keys ([[13 - Threat Model - API Keys and Service Accounts]]) |
| Hydra | Clients with public keys, scopes and audiences; issued tokens (by signature); signing keys encrypted with `secrets.system` | The admin API returns private signing keys ([[07 - Threat Model - Machine-to-Machine Services]], T6) | Admin port reachable only by introspecting services and operators |
| Oathkeeper | Its JWKS with the private key for user contexts; access rules | The private key mints user identity for every internal service | Secret mount; rotate by publishing the new key first |
| Kratos | Sessions | As in [[01 - Single Web App with Kratos Only]] | |
| In flight | Service tokens and user contexts in memory and on the wire | Bearer credentials for minutes or seconds | mTLS on every hop; never log `Authorization` or `X-User-Context` |

## Verifying the pattern

The verification runs Kratos v26.2.0 and Hydra v26.2.0 (native binaries, in-memory SQLite), Oathkeeper v26.2.0 (container), and a Go program (standard library only) that hosts the orders and billing services and drives the scenario. Hydra has two clients, `orders` (`billing.charge`, audience billing) and `reports` (`reports.read` and `billing.read`, audiences reports and billing), both with ES256 key pairs and no secrets. Kratos has Asha and Ravi; Asha's app logs in through Kratos's API flow and gets a session token. Lines starting with `[orders]` and `[billing]` are the services' logs. Files: `demos/05-patterns/06-s2s/` (`run.sh`, `main.go`, `oathkeeper.yml`, `rules.yml`, `hydra.yml`, `kratos.yml`, `identity.schema.json`).

```bash
cd "demos/05-patterns/06-s2s"
./run.sh   # Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock); ORY_BIN=/dir/with/binaries
```

> [!warning] Toy code
> Both services run in one process on 127.0.0.1 without network policy or mTLS, orders fetches a new service token per request, and orders has a test-only `peek` parameter that hands the user context to the harness. The run uses it to obtain a real gateway-minted context for sections 3 to 5.

Captured on 2026-11-29 with Kratos v26.2.0 built from the tag, Hydra v26.2.0, Oathkeeper v26.2.0 (container under Podman 5.4.2) and Go 1.27.4:

```text
run on 2026-11-29: Kratos master (built from the v26.2.0 tag), Hydra v26.2.0, Oathkeeper v26.2.0, go1.27.4
== 0. Setup: two service clients in Hydra (key pairs, no secrets), two people in Kratos
  Hydra client orders   -> 201 scope="billing.charge" audience=[https://billing.internal]
  Hydra client reports  -> 201 scope="reports.read billing.read" audience=[https://reports.internal https://billing.internal]
  Kratos identity asha@example.com -> 201
  Kratos identity ravi@example.com -> 201
  Asha's app logs in (Kratos API flow): session token ory_st_crk...

== 1. Asha checks out order 1: app -> gateway -> orders -> billing
      [orders] user context from the gateway: sub=ba439c09... email=asha@example.com aud=[https://orders.internal https://billing.internal] lifetime=60s
      [orders] own token from Hydra (private_key_jwt): ory_at_6z_Zy... scope=billing.charge aud=https://billing.internal
      [billing] allow: caller=orders scope=billing.charge user=asha@example.com order=1 (user context valid 60s more)
  POST gateway /orders/checkout?order=1 (Bearer session token) -> 200 charged order 1 to asha@example.com at the request of orders

== 2. Going around or through the gateway without a valid session
  gateway, made-up session token                             -> 401 {"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}
      [orders] POST /orders/checkout: rejected, no user-context JWT (X-User-Id header was "ba439c09-ff6f-48bd-bf18-58c672553987", ignored)
  orders directly, X-User-Id: Asha                           -> 401 no user-context JWT
      [orders] POST /orders/checkout: rejected, no user-context JWT (X-User-Id header was "", ignored)
  orders directly, Asha's Kratos session token               -> 401 no user-context JWT

== 3. A buggy or compromised orders service talks to billing directly
  (a user context minted for Asha by the gateway: iss=http://127.0.0.1:23344/ aud=[https://orders.internal https://billing.internal] sub=ba439c09... lifetime=60s)
      [billing] deny 403: caller orders: user context required (no user-context JWT)
  orders token, no user context, user=Ravi                   -> 403 caller orders: user context required (no user-context JWT)
      [billing] deny 403: caller orders asks to charge user b4e7544d... but the user context is ba439c09... (confused deputy)
  orders token, Asha's context, user=Ravi                    -> 403 caller orders asks to charge user b4e7544d... but the user context is ba439c09... (confused deputy)
      [billing] allow: caller=orders scope=billing.charge user=asha@example.com order=3 (user context valid 60s more)
  orders token, Asha's context, user=Asha                    -> 200 charged order 3 to asha@example.com at the request of orders

== 4. The reports service wants to charge too
      [billing] deny 403: caller reports: token audience [https://reports.internal] is not billing
  reports token for the reports API, Asha's context          -> 403 caller reports: token audience [https://reports.internal] is not billing
  reports asks Hydra for billing.charge                      -> 400 invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 2.0 Client is not allowed to request scope 'billing.charge'.
      [billing] deny 403: caller reports: scope [billing.read] lacks billing.charge
  reports token for billing, scope billing.read              -> 403 caller reports: scope [billing.read] lacks billing.charge
      [billing] allow: caller=orders scope=billing.charge user=asha@example.com order=3 (user context valid 60s more)
  reports replays the orders token it stole (bearer)         -> 200 charged order 3 to asha@example.com at the request of orders

== 5. Ravi revokes all of Asha's sessions
  DELETE /admin/identities/<asha>/sessions -> 204
  gateway, Asha's old session token                          -> 401 {"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}
      [billing] allow: caller=orders scope=billing.charge user=asha@example.com order=3 (user context valid 60s more)
  billing, the user context minted before revocation         -> 200 charged order 3 to asha@example.com at the request of orders
  waiting 61s for the user context to expire
      [billing] deny 403: caller orders: user context required (expired)
  billing, the same user context after its exp               -> 403 caller orders: user context required (expired)
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 1, the chain.** Oathkeeper accepted Asha's session token (checked with Kratos's `whoami`) and forwarded a 60-second JWT naming her identity, addressed to orders and billing. Orders authenticated to Hydra with a signed assertion, received a token for billing with exactly `billing.charge`, and called billing with both tokens. Billing logged the caller (`orders`), the scope, the user and the remaining lifetime of the user context.
- **Section 2, no way around the gateway.** A made-up session token stopped at Oathkeeper. Calling orders directly with an `X-User-Id` header, or with Asha's real Kratos session token, got `401`: orders accepts identity only as a JWT signed by the gateway and ignores headers. In a real cluster, NetworkPolicy would also stop the direct connection; the run shows the service holding even without it.
- **Section 3, the confused deputy.** Acting as a buggy or compromised orders, the harness asked billing to charge Ravi. Without a user context billing refused; with Asha's context and Ravi in the body it refused again, naming both identities. Only the matching request succeeded. Orders' broad `billing.charge` right is usable only for the user whose request it is serving.
- **Section 4, other callers.** The reports job's token for its own API failed billing's audience check. Hydra refused to give reports `billing.charge`, because its registration does not allow it; a `billing.read` token for billing failed the scope check. Then the honest limit: reports replayed orders' stolen service token together with Asha's context and billing accepted, logging `caller=orders`. Bearer tokens prove possession, not identity. Hydra v26.2.0 has no DPoP or certificate-bound tokens, so the binding has to come from mTLS: billing compares the peer's SPIFFE ID with the token's `client_id` ([[04 - mTLS and SPIFFE]]).
- **Section 5, revocation.** After Ravi deleted Asha's sessions, the gateway refused her old session token at once. A user context minted before the revocation still worked at billing until its `exp`, about a minute later, and then failed as expired. The context's lifetime is the revocation window for internal calls, which is why it should be seconds to a minute. Sections 3 to 5 also charged order 3 three times with the same context: within its lifetime a context is replayable, so state-changing endpoints need idempotency keys (here the order ID).

The second run gave identical verdicts. Random values: session and access tokens and identity IDs.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Hydra token endpoint down | Services cannot get new tokens; calls fail as cached tokens expire | Cache service tokens until shortly before `exp`; run Hydra with replicas; alert on token errors | Falling back to "trusted network" calls without tokens |
| Hydra admin API (introspection) down or slow | Callee cannot validate | Short per-token cache (seconds); or validate JWT access tokens locally for low-risk APIs and introspect for high-risk ones | Accepting unvalidated tokens |
| Oathkeeper down | Public API down | Fail closed; replicas | Exposing services directly "until it is back" |
| Gateway JWKS fetch fails | User contexts cannot be verified | Cache the key set, refresh on unknown `kid`, alert | Skipping signature verification |
| Clock skew | Spurious `expired` | NTP; a few seconds of leeway | Hours of leeway, which extend the revocation window |
| Service key leaked | Mallory gets tokens as that service | Register a new key, deploy, remove the old key; consider platform tokens instead of stored keys | Waiting for "the next rotation" |
| Token per request (as in the toy) | Load on Hydra ([[07 - Threat Model - Machine-to-Machine Services]], T9) | Cache per audience and scope | |
| Long call chains | Context expires mid-chain | Keep chains short; mint a fresh context at the edge per request | Raising the context lifetime to minutes or hours |

## Implementation checklist

- [ ] One Hydra client per service, `private_key_jwt` (or platform tokens through the JWT bearer grant), narrow `scope` and `audience` lists, client IDs that can never equal a user ID.
- [ ] Services cache service tokens per (scope, audience) until shortly before expiry.
- [ ] Every callee checks audience, scope and a caller policy; high-value APIs introspect.
- [ ] The gateway is the only public entry; it strips identity headers and mints a user-context JWT with a lifetime of seconds to a minute and an audience listing only the services on that route.
- [ ] Services accept user identity only from the gateway's signature (issuer, audience, expiry, `RS256` or the algorithm you chose), never from headers or the user's own token.
- [ ] Every action on behalf of a user checks that the request's user equals the context's `sub`, then the user's permission on the object.
- [ ] State-changing internal endpoints are idempotent per business key.
- [ ] NetworkPolicy limits who can reach each service and Hydra's admin port; mTLS with workload identity on every hop where a stolen bearer token matters, with the SPIFFE ID compared with the token's `client_id`.
- [ ] `Authorization` and `X-User-Context` never logged; logs carry caller, user and request ID.
- [ ] Key rotation for service keys and the gateway key rehearsed with overlap.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| No service trusts identity headers | Section 2 against every service | Header spoofing |
| Confused-deputy check in every acting service | Section 3: another user in the body must fail | [[07 - Threat Model - Machine-to-Machine Services]], T3 |
| Audience and scope enforced | Section 4 | Token replay between services, T2 |
| Hydra client registrations are minimal | `GET /admin/clients` reviewed against an inventory | Over-broad registration, T11 |
| Hydra admin port unreachable from ordinary services | Connect from a random pod | Client creation and private key export, T5 and T6 |
| Stolen-token risk addressed | mTLS with identity binding, or written acceptance | Section 4, last line |
| User-context lifetime short | Decode one; `exp - iat` | Section 5 |
| Gateway is the only route | NetworkPolicy and ingress review | Bypass |
| No user tokens forwarded downstream | Grep services for forwarding of the incoming `Authorization` | Audience restriction ([[05 - Service-to-Service Authentication Patterns]]) |
| Service credentials not stored where avoidable | Inventory of secrets per service ([[01 - Machine Identity Basics]]) | Leaks |

## In the homelab

The homelab's services trust the network today. When the capstone adds Hydra and a gateway, the first candidates are automated callers such as a job that queries the metrics API: one Hydra client each with `private_key_jwt`, narrow audiences, and an API or gateway that checks audience and scope. Whether internal calls get user context, mTLS or only network policy is your decision in [[13 - Operating Identity in the Homelab]] and [[02 - Capstone Architecture Options and Trust Boundaries]].

## When to use this pattern

| Situation | Use |
|---|---|
| Several services behind one edge, some acting for users | This pattern |
| Only machine jobs calling APIs, no users | Client credentials alone ([[06 - Client Credentials]]) |
| A mesh with mTLS already in place | This pattern with mesh identity as the transport layer and policy on SPIFFE IDs |
| Workloads on Kubernetes calling in-cluster APIs | Projected ServiceAccount tokens, possibly exchanged at Hydra ([[02 - Kubernetes ServiceAccount Tokens]]) |
| Third-party clients calling your APIs for users | Authorization code with Hydra ([[02 - Web App and APIs with Hydra Tokens]]) |
| Fine-grained per-object permissions | Add Keto ([[07 - Fine-Grained Permissions with Keto]]) |
| Gateway choice itself | [[08 - API Gateway Authorization]] |

## Key takeaways

- Every internal call answers three questions: which service, for which user, and may that combination do this. Each needs its own evidence.
- Service identity comes from Hydra client credentials with `private_key_jwt` (or platform tokens); user identity comes from a short-lived JWT the gateway mints after checking the session.
- The callee authorizes the combination. The run showed orders' broad right refused the moment the request named a different user than the context.
- Headers are not identity. A service that accepts `X-User-Id` is one curl command away from impersonation.
- Hydra v26.2.0 tokens are bearer tokens and Hydra has no token exchange. A stolen service token works for its lifetime unless mTLS binds callers to tokens.
- The user context's lifetime is the revocation window for internal calls; keep it short and make actions idempotent.

## Common misconceptions

- **"Inside the cluster everything is trusted."** Section 2 shows what a service must refuse even from inside.
- **"Forward the user's token to every service."** Either every service accepts tokens meant for others, or the token lists every service as audience; both undo audience restriction.
- **"Client credentials tell billing who the user is."** They tell billing who the service is. The user comes from somewhere else.
- **"`private_key_jwt` makes the access token unstealable."** It protects the token request; the access token is still a bearer token (section 4).
- **"Revoking the session stops everything at once."** It stops new requests at the edge; user contexts already minted live until `exp` (section 5).
- **"Scopes are enough."** Without a user check, a service with `billing.charge` can charge anyone.

## Self-check questions

1. Which two tokens arrive at billing, who minted each, and which question does each answer?
2. Why did orders refuse Asha's real Kratos session token in section 2?
3. What exactly stopped the confused deputy in section 3?
4. Why did billing accept the stolen orders token, and what would stop it?
5. After Asha's sessions were revoked, why did one more charge succeed, and how do you shrink that window?
6. Why does the gateway list two audiences in the user context, and what would go wrong with an empty audience?

> [!success]- Answers
> 1. The service token from Hydra (client credentials): which service is calling and what it may ask for. The user-context JWT from Oathkeeper: which user's request this is, as authenticated at the edge moments ago.
> 2. Orders accepts identity only as a JWT signed by the gateway. A Kratos session token is a credential for the gateway's `whoami` check, not a statement services should interpret; accepting it would also let any service that sees it replay it.
> 3. Billing compared the user named in the request with the `sub` of the gateway-signed context and refused the mismatch; without a context it refused outright.
> 4. A bearer token proves only possession, and Hydra v26.2.0 cannot bind tokens to a key. mTLS between services, with billing checking that the peer certificate's identity matches the token's `client_id`, stops replay by another service; DPoP or certificate-bound tokens would stop it at the token level if the authorization server supported them.
> 5. The context had been minted before the revocation and remained valid until its `exp`. Shorten its lifetime and keep call chains short; for very sensitive actions, have the service re-check the session or a revocation list.
> 6. The context is meant for exactly the services on the checkout path: orders and billing. An empty or wildcard audience would let any service that receives it present it to any other service as proof of the user.

## Exercises

1. Make orders cache its service token per audience until 30 seconds before `exp`, and measure the token requests Hydra receives during a burst.
2. Add Keto: billing checks `Order:<id>#owner@<context sub>` before charging ([[08 - Keto APIs, Deployment and Testing]]).
3. Switch Hydra's `orders` client to JWT access tokens and validate them locally in billing; then repeat the revocation step of [[07 - Threat Model - Machine-to-Machine Services]] and compare.
4. Put the two services behind SPIRE-issued certificates ([[04 - mTLS and SPIFFE]]) and make billing reject a token whose `client_id` differs from the peer's SPIFFE ID; rerun the stolen-token line of section 4.
5. Do [[Lab 11 - Protecting an API with Oathkeeper]] and [[Lab 18 - Workload Identity]].

## What changed in your mental model?

Before: service-to-service auth meant "give each service a token". After: each call carries two separate claims, the caller's identity and the user's, proven by two different authorities, and the callee authorizes their combination. Tokens identify; only mTLS or sender-constrained tokens bind them to the caller; and every user context is a small revocation window that you choose.

## Can you explain this to a teammate?

A teammate proposes that orders simply add `X-User-Id: <id>` when calling billing, "because orders already authenticated the user". Using sections 2 to 4 of the run, explain in two minutes what billing would then be trusting, and what the two-token design costs and buys instead.

## Red-team this design

> All services share one Hydra client `internal` with every scope and audience. Tokens live 24 hours so services rarely refresh. The gateway forwards the user's Kratos session token to every service, and services call `whoami` themselves. Billing trusts any token with `billing.charge` and reads the user from the request body. Hydra's admin port is open inside the cluster so that any service can introspect. Logs include request headers for debugging.

What can go wrong?

> [!success]- Discussion
> - **One shared client:** no attribution, and any service can do anything ([[07 - Threat Model - Machine-to-Machine Services]], T10 and T11).
> - **24-hour tokens:** a leaked token is useful all day; rotation and revocation help only with introspection.
> - **Session token forwarded everywhere:** every service holds a credential that logs Asha in as herself at the edge; one compromised service can replay it against any route.
> - **User from the body:** the confused deputy of section 3, with no defence.
> - **Admin port open:** any compromised pod creates clients, reads private signing keys and forges tokens (T5, T6).
> - **Headers in logs:** service tokens and session tokens in the logging pipeline.
> - **Better:** a client per service with narrow scopes and audiences, minutes-long tokens cached by services, a gateway-minted user context with a short lifetime and a per-route audience, the user from the context, introspection through a restricted admin network, mTLS for binding, and header redaction.

## Common interview and system-design question

*"How should microservices authenticate to each other, and how does a downstream service know which user a request is for?"* A strong answer separates the caller's identity (client credentials with asymmetric client authentication or platform workload identity, plus mTLS) from the user's identity (token exchange where supported; otherwise a gateway-minted, short-lived, audience-restricted context), and has each callee authorize the combination to prevent confused deputies. It covers validation choices (introspection versus local JWT and the revocation gap), token caching, idempotency, the admin-plane exposure of the authorization server, and what Hydra v26.2.0 lacks (token exchange, sender constraint) with the compensating controls.

## What to build next

Read [[07 - Fine-Grained Permissions with Keto]] to replace the hard-coded caller policy and ownership checks with relationship-based permissions, then [[08 - API Gateway Authorization]] for the gateway's own role. The attacks on this design are in [[07 - Threat Model - Machine-to-Machine Services]] and [[13 - Threat Model - API Keys and Service Accounts]].

**Next:** [[07 - Fine-Grained Permissions with Keto]]
