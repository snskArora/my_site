#iam-ory #protocols #hydra

# Token exchange

> [!abstract] What you will learn
> - Why a service that receives a user's access token should not simply forward it to the next service, and what token exchange (RFC 8693) does instead.
> - The request and response: `subject_token`, `actor_token`, token type URIs, `audience`, `resource`, `scope`, `issued_token_type`.
> - The difference between delegation ("orders-api acting for Asha") and impersonation ("indistinguishable from Asha"), and how the `act` and `may_act` claims express it.
> - The policy decisions a security token service must make, and what goes wrong when it skips them, shown with a working toy STS.
> - What Ory Hydra v26.2.0 does and does not support here: no RFC 8693 grant, but an RFC 7523 JWT bearer grant that covers part of the same ground, both captured live.
> - When to use token exchange, and the simpler alternatives that are often enough.

## The problem

Asha uses `app.example.com`, which calls `orders-api` with her access token. To answer, `orders-api` must call `inventory-api`. What does it send?

**Forwarding Asha's token** is the obvious answer and a bad one. The token's audience is `orders-api` ([[14 - Access, ID and Refresh Tokens]]). If `inventory-api` checks audience, as RFC 9700 says every resource server must ("If it was not, the resource server MUST refuse to serve the respective request", [RFC 9700 §2.3](https://www.rfc-editor.org/rfc/rfc9700#section-2.3)), it rejects the token. If it does not check, then every service in the chain accepts every other service's tokens, and a compromised `orders-api` can replay Asha's token anywhere. The token also carries all of Asha's scopes, far more than the inventory call needs.

**Using orders-api's own client-credentials token** ([[06 - Client Credentials]]) gets past the audience check, but now `inventory-api` sees only "orders-api" and has no idea whose stock it is looking up. Every per-user rule in `inventory-api` must then trust a user ID that `orders-api` puts in a header, and a compromised `orders-api` can claim to be anyone.

**Token exchange** gives a third answer: `orders-api` asks a **security token service (STS)** to trade Asha's token for a new one that names Asha as the subject, names `orders-api` as the party acting for her, is addressed to `inventory-api` only, carries only `inventory:read`, and lives for minutes. RFC 8693 ("OAuth 2.0 Token Exchange", January 2020) defines this as an extension grant on the ordinary token endpoint, and describes exactly this case: "An OAuth resource server, for example, might assume the role of the client during token exchange in order to trade an access token that it received in a protected resource request for a new token that is appropriate to include in a call to a backend service" ([RFC 8693 §1](https://www.rfc-editor.org/rfc/rfc8693#section-1)).

## Delegation versus impersonation

RFC 8693 distinguishes two meanings of "A acts for B" ([RFC 8693 §1.1](https://www.rfc-editor.org/rfc/rfc8693#section-1.1)):

- **Impersonation:** "When principal A impersonates principal B, A is given all the rights that B has within some defined rights context and is indistinguishable from B in that context." The downstream service sees only B.
- **Delegation:** "principal A still has its own identity separate from B, and it is explicitly understood that while B may have delegated some of its rights to A, any actions taken are being taken by A representing B. In a sense, A is an agent for B."

Delegation is what you want in service chains: logs and policies at `inventory-api` can say "Asha, through orders-api". Impersonation is for narrow cases such as a support engineer reproducing a user's problem, and it hides who really acted, so it needs tight control and its own audit trail.

In a JWT, delegation is expressed with the `act` (actor) claim. A token "composed of information about multiple subjects" is called a composite token ([RFC 8693 §1.1](https://www.rfc-editor.org/rfc/rfc8693#section-1.1)). Illustrative claims (step 4 of the demo below shows a captured token of this shape):

```json
{
  "iss": "https://sts.example.com",
  "sub": "asha",
  "aud": "https://inventory.example.com",
  "scope": "inventory:read",
  "act": { "sub": "orders-api" }
}
```

Chains nest: "The outermost `act` claim represents the current actor while nested `act` claims represent prior actors." Only the current actor counts for decisions: "the consumer of a token MUST only consider the token's top-level claims and the party identified as the current actor by the `act` claim. Prior actors identified by any nested `act` claims are informational only" ([RFC 8693 §4.1](https://www.rfc-editor.org/rfc/rfc8693#section-4.1)).

The `may_act` claim works in the opposite direction: placed in the *subject* token, it says who is allowed to become an actor for that subject, which the STS can use to decide whether to permit the exchange ([RFC 8693 §4.4](https://www.rfc-editor.org/rfc/rfc8693#section-4.4)).

## The messages

```mermaid
sequenceDiagram
    autonumber
    participant B as "Asha's browser"
    participant O as "orders-api"
    participant S as "STS (token endpoint)"
    participant I as "inventory-api"
    B->>O: GET /orders, Authorization: Bearer (Asha's token, aud=orders)
    O->>S: POST /token grant_type=token-exchange, subject_token=Asha's token, actor_token=orders-api's token, audience=inventory, scope=inventory:read
    Note over S: Authenticate the client, validate both tokens, apply policy
    S-->>O: 200 access_token (sub=asha, act.sub=orders-api, aud=inventory), issued_token_type
    O->>I: GET /stock, Authorization: Bearer (exchanged token)
    Note over I: Checks iss, aud, exp, scope, and act.sub
    I-->>O: 200 stock for asha
```

### The request

A form-encoded `POST` to the token endpoint, with client authentication, and these parameters ([RFC 8693 §2.1](https://www.rfc-editor.org/rfc/rfc8693#section-2.1)):

| Parameter | Required | Meaning |
|---|---|---|
| `grant_type` | Yes | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` | Yes | "A security token that represents the identity of the party on behalf of whom the request is being made" |
| `subject_token_type` | Yes | A token type URI (below) |
| `actor_token` | No | "A security token that represents the identity of the acting party" |
| `actor_token_type` | If `actor_token` present | Token type URI; "MUST NOT be included otherwise" |
| `resource` | No | Absolute URI of the target service; may repeat |
| `audience` | No | Logical name of the target service; may repeat |
| `scope` | No | Desired scope "in the context of the service or resource where the token will be used" |
| `requested_token_type` | No | The kind of token wanted |

When both `audience`/`resource` and `scope` are given, "the requested access rights of the token are the Cartesian product of all the scopes at all the target services", and the RFC advises clients to "exercise discretion in the breadth of the access requested" ([RFC 8693 §2.1.1](https://www.rfc-editor.org/rfc/rfc8693#section-2.1.1)).

**Token type URIs** ([RFC 8693 §3](https://www.rfc-editor.org/rfc/rfc8693#section-3)): `urn:ietf:params:oauth:token-type:access_token`, `…:refresh_token`, `…:id_token`, `…:saml1`, `…:saml2`, and `…:jwt` (from the JWT RFC). The RFC explains the subtle difference: "An access token represents a delegated authorization decision, whereas JWT is a token format." Use `access_token` for a token the same server issued; use `jwt` when you are sending a JWT as such, for example across domains.

> [!danger] Production-critical
> Authenticate every client that calls the STS. RFC 8693 §2.1 leaves client authentication to the deployment, but warns that "omitting client authentication allows for a compromised token to be leveraged via an STS into other tokens by anyone possessing the compromised token." An unauthenticated STS turns every leaked token into a master key.

### The response

A normal token response ([RFC 8693 §2.2.1](https://www.rfc-editor.org/rfc/rfc8693#section-2.2.1)) with one addition:

| Field | Meaning |
|---|---|
| `access_token` | The issued token. "The identifier `access_token` is used for historical reasons and the issued token need not be an OAuth access token" |
| `issued_token_type` | Required. A token type URI for what was issued |
| `token_type` | How to use it, usually `Bearer`; `N_A` if the issued token is not usable as an access token |
| `expires_in` | Recommended |
| `scope` | Required if it differs from what was requested |
| `refresh_token` | Usually absent: "A refresh token will typically not be issued when the exchange is of one temporary credential … for a different temporary credential" |

Errors use RFC 6749's format. An invalid or unacceptable subject or actor token gets `invalid_request`; a target the server will not issue for gets `invalid_target` ([RFC 8693 §2.2.2](https://www.rfc-editor.org/rfc/rfc8693#section-2.2.2)); other codes such as `invalid_scope` "may also be used".

### What the exchange does not do

"In the absence of one-time-use or other semantics specific to the token type, the act of performing a token exchange has no impact on the validity of the subject token or actor token. Furthermore, the exchange is a one-time event and does not create a tight linkage between the input and output tokens" ([RFC 8693 §2.1](https://www.rfc-editor.org/rfc/rfc8693#section-2.1)). Revoking Asha's original token does not revoke tokens already exchanged from it, unless your implementation builds that in. Keep exchanged tokens short-lived.

## What each party trusts and decides

| Party | Trusts | Decides |
|---|---|---|
| STS | The issuers of the subject and actor tokens; its own client registry | Whether this client may exchange this subject's token, for which audience, with which scopes, as delegation or impersonation |
| Calling service (`orders-api`) | The STS | Which audience and minimal scope it needs |
| Downstream service (`inventory-api`) | The STS's signing key | `iss`, `aud`, `exp`, `scope`, and whether the current `act.sub` is a caller it accepts |
| Original authorization server (Hydra) | Its own tokens | Whether the subject token is still active, when the STS asks |

The RFC deliberately leaves all policy to the deployment: "no requirements are placed on the trust model in which an implementation might be deployed" ([RFC 8693 §1](https://www.rfc-editor.org/rfc/rfc8693#section-1)). Its security considerations add only that delegation and impersonation "introduce unique security issues" and suggest the `scope` claim and short lifetimes to restrict abuse ([RFC 8693 §5](https://www.rfc-editor.org/rfc/rfc8693#section-5)). In practice an STS needs at least the three rules the demo implements:

1. **A service may exchange only tokens addressed to it.** Otherwise any service that sees a token in transit, or steals one, can turn it into tokens for anything.
2. **Never widen.** The new token's scopes must be a subset of the subject token's, and meaningful for the target.
3. **Delegation by default; impersonation by explicit permission.** Require an `actor_token` that proves the caller's identity, and allow `act`-less tokens only to a short list of clients.

## Seeing it: a toy STS next to Hydra

> [!info] Standard versus implementation
> Ory Hydra v26.2.0 does not implement RFC 8693. Its OAuth handlers are listed in `fositex/config.go` (`defaultFactories`): authorization code, implicit, client credentials, refresh token, OpenID Connect flows, revocation, introspection, PKCE, the RFC 7523 JWT bearer grant, a verifiable-credentials endpoint, and the device grant. There is no token-exchange handler. (Hydra's Go handler for `POST /oauth2/token` is named `oauth2TokenExchange`, and its OpenAPI model `oAuth2TokenExchange`, in `oauth2/handler.go`; the name means "exchange a code or refresh token for tokens", not RFC 8693.) A search of the Ory documentation repository (read 2026-11-29) found no RFC 8693 support; the only "token exchange" there is Kratos's session token exchange code for native social sign-in, an unrelated feature.

So the demo in `demos/03-protocols/02-08-token-exchange/` builds a minimal STS in Go (standard library only) and runs it next to Hydra v26.2.0:

- **Hydra** (`127.0.0.1:20310`, admin `:20311`) issues Asha's access token through the authorization code flow with PKCE (the toy login UI from [[07 - Device Authorization Flow]] auto-approves as `asha`), and issues client-credentials tokens to `orders-api` and `inventory-api`.
- **The STS** (`:20313`) implements the RFC 8693 request. It validates Hydra tokens by calling Hydra's introspection endpoint ([[09 - Introspection and Revocation]]), validates its own earlier tokens by signature, applies the three policy rules above, and issues short-lived ES256 JWTs (`iss: https://sts.example.com`, 5 minutes).
- **`inventory-api`** (`:20314`) accepts only STS tokens with `aud: https://inventory.example.com` and `inventory:read`, and reports who it thinks it is serving.

The STS's decision logic, from `main.go`:

```go
	// Policy 1: a service may only exchange tokens that were addressed to it.
	callerAud := "https://" + strings.TrimSuffix(user, "-api") + ".example.com"
	if user != "support-console" && !slices.Contains(subj.aud, callerAud) {
		stsError(w, "invalid_request", fmt.Sprintf("subject_token audience %v does not include the caller %s", subj.aud, callerAud))
		return
	}
	aud := r.FormValue("audience")
	allowed, ok := targets[aud]
	if !ok {
		stsError(w, "invalid_target", "no policy for audience "+aud)
		return
	}
	// Policy 2: never more than the subject token had, and only scopes the target understands.
	scope := strings.Fields(r.FormValue("scope"))
	for _, s := range scope {
		if !slices.Contains(subj.scope, s) || !slices.Contains(allowed, s) {
			stsError(w, "invalid_scope", "scope "+s+" exceeds the subject_token or the target")
			return
		}
	}
	...
	// Policy 3: delegation needs an actor token for the caller; impersonation needs explicit permission.
	if at := r.FormValue("actor_token"); at != "" {
		if r.FormValue("actor_token_type") != tokenType+"access_token" {
			stsError(w, "invalid_request", "unsupported actor_token_type")
			return
		}
		a := introspect(at)
		if a["active"] != true || a["client_id"] != user {
			stsError(w, "invalid_request", "actor_token is not an active token of the calling client")
			return
		}
		act := map[string]any{"sub": user}
		if subj.act != nil {
			act["act"] = subj.act
		}
		c["act"] = act
	} else if !cl.impersonate {
		stsError(w, "invalid_request", user+" may not impersonate; send an actor_token for delegation")
		return
	}
```

> [!warning] Toy code
> The STS authenticates its clients with hard-coded Basic credentials, derives each caller's audience from its name, keeps its signing key in memory, publishes no JWKS, and has no rate limiting or audit log. The `support-console` client may impersonate anyone, which no real policy should allow without approval and logging. It exists to show the protocol and the policy decisions, not as a template.

`run.sh` builds the login UI and the demo, starts Hydra and the UI, and runs the scenario. Output (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output apart from tokens, `exp` values, and one `expires_in` of 3599 instead of 3600):

```text
Version:    v26.2.0
== 1. Hydra's discovery document and a token exchange request sent straight to Hydra
grant_types_supported: [authorization_code implicit client_credentials refresh_token urn:ietf:params:oauth:grant-type:device_code]
POST /oauth2/token grant_type=token-exchange -> HTTP 400 error=invalid_request
   error_description="The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified."
== 2. Asha signs in to web-app (authorization code + PKCE); Hydra issues her token for orders
introspection: sub=asha client_id=web-app aud=[https://orders.example.com] scope="orders:read inventory:read"
== 3. orders-api forwards Asha's token unchanged to the inventory API
GET /stock -> HTTP 401 {"error":"invalid_token","why":"not a JWT"}
== 4. Delegation: orders-api exchanges Asha's token, proving its own identity with an actor token
POST sts/token (orders-api) -> HTTP 200 {"access_token":"eyJhbGciOiJFUzI1NiIsImtp...r9tQObfA","expires_in":300,"issued_token_type":"urn:ietf:params:oauth:token-type:access_token","scope":"inventory:read","token_type":"Bearer"}
   claims: {"act":{"sub":"orders-api"},"aud":"https://inventory.example.com","client_id":"orders-api","exp":1795923431,"iss":"https://sts.example.com","scope":"inventory:read","sub":"asha"}
GET /stock with the exchanged token -> HTTP 200 {"acting_service":"orders-api","for_user":"asha","stock":{"sku-42":7}}
== 5. Policy checks at the STS
scope inventory:write (not in Asha's token) -> HTTP 400 {"error":"invalid_scope","error_description":"scope inventory:write exceeds the subject_token or the target"}
audience payroll (no policy) -> HTTP 400 {"error":"invalid_target","error_description":"no policy for audience https://payroll.example.com"}
reports-api presents Asha's token (not addressed to it) -> HTTP 400 {"error":"invalid_request","error_description":"subject_token audience [https://orders.example.com] does not include the caller https://reports.example.com"}
orders-api without actor_token (impersonation) -> HTTP 400 {"error":"invalid_request","error_description":"orders-api may not impersonate; send an actor_token for delegation"}
== 6. Impersonation by a client that is allowed to impersonate
POST sts/token (support-console) -> HTTP 200 {"access_token":"eyJhbGciOiJFUzI1NiIsImtp...JX1tQ8iQ","expires_in":300,"issued_token_type":"urn:ietf:params:oauth:token-type:access_token","scope":"inventory:read","token_type":"Bearer"}
   claims: {"aud":"https://inventory.example.com","client_id":"support-console","exp":1795923431,"iss":"https://sts.example.com","scope":"inventory:read","sub":"asha"}
GET /stock -> HTTP 200 {"acting_service":"nobody (impersonation)","for_user":"asha","stock":{"sku-42":7}}
== 7. A chain: inventory-api exchanges the delegated token to call pricing
POST sts/token (inventory-api) -> HTTP 200 {"access_token":"eyJhbGciOiJFUzI1NiIsImtp...0mGPmhcg","expires_in":300,"issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer"}
   claims: {"act":{"act":{"sub":"orders-api"},"sub":"inventory-api"},"aud":"https://pricing.example.com","client_id":"inventory-api","exp":1795923431,"iss":"https://sts.example.com","sub":"asha"}
== 8. Asha's original token is revoked at Hydra
POST /oauth2/revoke -> HTTP 200; introspection active=false
a new exchange of the revoked token -> HTTP 400 {"error":"invalid_request","error_description":"subject_token is not active"}
GET /stock with the token exchanged in step 4 -> HTTP 200 {"acting_service":"orders-api","for_user":"asha","stock":{"sku-42":7}}
== 9. Hydra's JWT bearer grant (RFC 7523): Hydra trusts the STS key for subject asha
POST /admin/trust/grants/jwt-bearer/issuers -> HTTP 201 issuer=https://sts.example.com subject=asha scope=[inventory:read]
POST /oauth2/token grant_type=jwt-bearer -> HTTP 200 {"access_token":"ory_at_20R7oU2Vz8P72EcUL...u6mgacRw","expires_in":3600,"scope":"inventory:read","token_type":"bearer"}
introspection: sub=asha client_id=orders-api scope="inventory:read"
the same assertion again -> HTTP 400 {"error":"jti_known","error_description":"The jti was already used."}
```

### Reading the output

- **Step 1:** Hydra does not list token exchange in `grant_types_supported`, and a token-exchange request fails. Two details matter for debugging. Hydra let `orders-api` register `urn:ietf:params:oauth:grant-type:token-exchange` in its `grant_types` without complaint (client registration does not check grant types against the handlers). And the error is `invalid_request` with a description about `redirect_uri`, not the `unsupported_grant_type` that RFC 6749 §5.2 defines for this case: when no handler accepts a grant type, fosite returns a bare `ErrInvalidRequest` (`fosite/access_request_handler.go`, `NewAccessRequest`).
- **Step 2:** Asha's Hydra token is opaque, has `aud: https://orders.example.com`, and carries both of her scopes.
- **Step 3:** forwarding it fails at `inventory-api`, which accepts only STS-issued tokens for itself. This is the situation token exchange exists for.
- **Step 4, the core:** the STS issued a token for Asha (`sub`), naming `orders-api` as the actor (`act.sub`), addressed only to inventory (`aud`), with only `inventory:read`, for five minutes. `inventory-api` accepted it and knows both who the user is and which service is acting.
- **Step 5:** each policy rule fired once. Scope widening got `invalid_scope`; an unknown target got `invalid_target`; `reports-api` presenting a token that was never addressed to it got `invalid_request` (this is the rule that stops token laundering); and `orders-api` asking for an impersonation token without an actor token was refused.
- **Step 6:** `support-console`, which the STS allows to impersonate, got a token with no `act` claim. `inventory-api` saw Asha and "nobody": it cannot tell that a support engineer is acting. That is what impersonation means, and why it must be rare and logged at the STS.
- **Step 7:** `inventory-api` exchanged the delegated token again. The nested `act` records the chain: current actor `inventory-api`, prior actor `orders-api`. A pricing service applies policy to `inventory-api` only; `orders-api` is history (RFC 8693 §4.1).
- **Step 8:** after Hydra revoked Asha's token, a *new* exchange failed because the STS introspects the subject token. The token exchanged in step 4 kept working, exactly as RFC 8693 §2.1 says: no tight linkage. Its five-minute lifetime is the real limit.
- **Step 9:** Hydra's RFC 7523 grant in action. After an administrator told Hydra to trust the STS's public key for issuer `https://sts.example.com` and subject `asha`, limited to `inventory:read`, `orders-api` presented an STS-signed JWT assertion and got a Hydra access token for `asha`. Replaying the same assertion failed with `jti_known`.

## How it looks in Ory

### What Hydra v26.2.0 offers instead

**The JWT bearer grant (RFC 7523).** RFC 7523 ("JSON Web Token (JWT) Profile for OAuth 2.0 Client Authentication and Authorization Grants", May 2015) lets a client present a JWT, signed by an issuer the authorization server trusts, as the grant: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with "a single JWT" in the `assertion` parameter ([RFC 7523 §2.1](https://www.rfc-editor.org/rfc/rfc7523#section-2.1)). It covers the cross-domain half of token exchange: "this JWT from a party I trust names subject X; give me a token for X here". It does not express delegation (no `act`), and the trust is configured per issuer and subject in advance, not decided per request.

In Hydra v26.2.0 (`oauth2/trust/handler.go`, `fosite/handler/rfc7523/handler.go`):

| Aspect | Behaviour |
|---|---|
| Trust configuration | Admin API `POST /admin/trust/grants/jwt-bearer/issuers` with `issuer`, `subject` (or `allow_any_subject`), `scope`, `jwk` (the public key) and `expires_at` |
| Client | Must authenticate and list `urn:ietf:params:oauth:grant-type:jwt-bearer` in `grant_types`. RFC 7523 makes client authentication optional; Hydra hard-codes it as required (`fositex/config.go`, `GetGrantTypeJWTBearerCanSkipClientAuth` returns `false`) |
| Required assertion claims | `iss`, `sub`, `aud` containing Hydra's token endpoint URL, `exp`, and by default `iat` and `jti` (`oauth2.grant.jwt.iat_optional` and `jti_optional` default `false`) |
| Lifetime cap | `exp - iat` at most `oauth2.grant.jwt.max_ttl`, default `720h` |
| Replay | Each `jti` is accepted once (`jti_known`, captured in step 9) |
| Scopes | Limited to the scopes in the trust relationship (`invalid_scope` otherwise) |
| Discovery | Not listed in `grant_types_supported`, although the grant works (captured in step 1) |

**Asking for the right audience up front.** Hydra supports an `audience` parameter on authorization and client-credentials requests, restricted to the audiences registered on the client ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]). If `app.example.com` knows Asha's request will touch both orders and inventory, it can ask for a token with both audiences. That avoids an STS at the price of broader tokens, the trade-off RFC 9700 §2.3 warns about.

### Building or adding an STS

If you need real delegation chains with `act` claims, the open-source routes are a dedicated STS service in front of Hydra (as in the demo, with the policy rules above, a published JWKS, persistent signing keys and audit logging) or an authorization server that implements RFC 8693. Choosing a product for this is outside the scope of this chapter; check any candidate against the policy table above.

> [!question] Verify against current documentation
> Token exchange support is the kind of feature that appears in later releases. Before building an STS, check the Hydra changelog and the Ory documentation for RFC 8693 support in the version you run; this chapter's statement is for the open-source v26.2.0 release.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Hydra returns `invalid_request` mentioning `redirect_uri` for a token-exchange request | Hydra v26.2.0 has no RFC 8693 handler; the description is generic |
| Downstream rejects forwarded user tokens | Correct audience checks; use exchange or request the audience up front |
| Downstream accepts tokens meant for other services | Missing audience check: any compromised service can replay tokens everywhere |
| Any service can mint tokens for any user through the STS | STS does not check that the subject token was addressed to the caller, or does not authenticate clients |
| Exchanged tokens carry more scope than the user's token | STS does not intersect requested scopes with the subject token's |
| Logs at a downstream service show the user but never the service | Impersonation tokens (no `act`), or the service ignores `act` |
| Access continues after the user's token is revoked | Exchanged tokens are independent (RFC 8693 §2.1); keep them short or propagate revocation yourself |
| `jti_known` from Hydra's JWT bearer grant | Assertion reused; mint a new `jti` per request |
| `invalid_grant` "aud … identifies the authorization server" | Assertion's `aud` is not exactly Hydra's token endpoint URL |

## Debugging

- **Decode the exchanged token** locally ([[02 - Inspecting and Validating Tokens Safely]]) and read `sub`, `act`, `aud`, `scope` and `exp` before reading code.
- **Introspect the subject token** at Hydra (`POST /admin/oauth2/introspect`) to see what the STS saw: `active`, `aud`, `scope`, `client_id`.
- **Test each STS policy with a negative case**, as step 5 does. An STS that has only ever been tested with valid requests is an STS with no policy.
- **For the JWT bearer grant**, read Hydra's `error_description`: it names the missing or wrong claim (`aud`, `exp`, `iat`, `jti`), the issuer and subject pair it could not find, or the scope the trust relationship does not allow.

## When to use token exchange

| Situation | Choice |
|---|---|
| A service must call another service on behalf of the user, with per-user decisions downstream | Token exchange with delegation (`act`), short-lived, narrowed audience and scope |
| A service calls another service for itself, not for a user | Client credentials ([[06 - Client Credentials]]) |
| One frontend needs a token for two known APIs | Request both audiences up front, if the extra breadth is acceptable |
| A trusted external issuer vouches for a user and you need a local token | RFC 7523 JWT bearer grant (Hydra supports it) |
| Support staff need to see what a user sees | Impersonation through a dedicated, approved and logged path; prefer a read-only "view as" feature in the application |
| Workloads trading a platform identity token for a cloud or API token | A token-exchange-style flow is the usual shape; see [[Lab 18 - Workload Identity]] |

## Key takeaways

- Forwarding a user's token down a service chain either fails audience checks or makes every service accept every token. Token exchange issues a new, narrower token for each hop.
- RFC 8693 defines the request (`subject_token`, optional `actor_token`, target and scope) and the response (`issued_token_type`), and leaves all policy to the STS.
- Delegation keeps both identities (`sub` plus `act`); impersonation makes the actor indistinguishable from the user. Prefer delegation.
- An STS must authenticate clients, accept only tokens addressed to the caller, never widen scope, and allow impersonation only explicitly.
- Exchanged tokens are independent of the subject token: revocation does not propagate by itself.
- Ory Hydra v26.2.0 has no RFC 8693 grant, but supports the RFC 7523 JWT bearer grant with per-issuer trust, which covers the cross-domain case.

## Common misconceptions

- **"Token exchange makes a token valid somewhere it was not."** It issues a *new* token under the STS's policy; the original is unchanged.
- **"The `act` claim is just for logging."** It is the identity of the current actor, and RFC 8693 §4.1 says access decisions consider it. Nested `act` values are the informational part.
- **"Impersonation is delegation with fewer claims."** Impersonation removes the actor from the downstream service's view entirely. It needs stronger controls, not weaker ones.
- **"Revoking the user's token revokes everything derived from it."** Not under RFC 8693 by default.
- **"Hydra supports token exchange because its token endpoint is called `oauth2TokenExchange`."** The name refers to the ordinary token endpoint.

## Self-check questions

1. Name two problems with forwarding a user's access token from `orders-api` to `inventory-api`.
2. What is the difference between `subject_token` and `actor_token`?
3. In step 7's token, which party should a pricing service apply its access rules to, and why?
4. Why did the STS refuse `reports-api` in step 5, and what attack does that rule prevent?
5. What happened to the step 4 token after Asha's token was revoked, and which RFC sentence explains it?
6. What can Hydra's RFC 7523 grant do that resembles token exchange, and what can it not do?

> [!success]- Answers
> 1. It fails audience checks at a correctly built `inventory-api`, or, if audience is not checked, every service accepts every other service's tokens so one compromised service can replay user tokens anywhere. It also carries all of the user's scopes rather than only what the downstream call needs.
> 2. The `subject_token` represents the party on whose behalf the request is made (Asha); the `actor_token` represents the party that will act for them (`orders-api`), so the STS can issue a delegation token naming both.
> 3. The current actor, `inventory-api` (outermost `act.sub`), together with the top-level claims (`sub: asha`, `aud`, `scope`). The nested `orders-api` is informational only (RFC 8693 §4.1).
> 4. Asha's token was addressed to `orders-api`, not `reports-api`. Without the rule, any service that obtained a user's token, legitimately in transit or by theft, could exchange it for tokens to other services: token laundering.
> 5. It kept working until its own expiry. RFC 8693 §2.1: the exchange "does not create a tight linkage between the input and output tokens", and has "no impact on the validity of the subject token".
> 6. It can turn a JWT signed by a trusted issuer, naming a subject, into a Hydra access token for that subject with limited scopes. It cannot express delegation (no actor or `act` claim), and trust is configured in advance per issuer and subject instead of decided per request against an incoming token.

## Exercises

1. Add `may_act` support: when the subject token is an STS JWT containing `may_act`, allow delegation only to the listed `sub`. Write the negative test first.
2. Publish the STS's public key as a JWKS at `/.well-known/jwks.json` and change `inventory-api` to fetch it, instead of sharing the key in memory. What caching and rotation rules from [[12 - JWT Algorithms, Keys and JWKS]] apply?
3. Make step 8 fail: keep a mapping from Hydra token signatures to exchanged `jti` values, and have `inventory-api` call back to the STS for revoked `jti`s. What did that cost in statelessness?
4. Change the impersonation rule so that `support-console` must also send an `actor_token` for a named engineer, and the issued token carries `act` after all. Is it still impersonation?
5. Configure Hydra's `oauth2.grant.jwt.max_ttl` to `5m` and send an assertion with a 10-minute lifetime. Record the error.

## What changed in your mental model?

Before: a token is something you pass along until someone stops accepting it. After: a token is addressed to one audience, and crossing into another service is a policy decision made by an STS that issues a new, narrower token, ideally naming both the user and the service acting for them. You now look at a service chain and ask, for each hop, "whose token is this, who is acting, and who decided this hop was allowed?"

## Can you explain this to a teammate?

A teammate proposes that all internal services accept any access token issued by Hydra, so `orders-api` can just forward the user's token. In two minutes, explain using steps 3, 4 and 5 of the demo what that design allows a compromised service to do, and what token exchange changes.

## Red-team this design

> An STS accepts token-exchange requests from any internal service without client authentication, because "it is behind the firewall". It accepts any active access token as `subject_token`, copies all scopes from the subject token into the new token, sets `aud` to whatever the caller asks for, issues tokens valid for 24 hours, and omits `act` because "the downstream services only care about the user". Downstream services check signature and expiry only.

What can go wrong?

> [!success]- Discussion
> - **No client authentication:** anyone on the internal network with one leaked token can mint tokens for any service (RFC 8693 §2.1 warns about exactly this).
> - **Any active token accepted:** a service can exchange tokens never addressed to it, so one compromised service can reach everything any user can reach.
> - **Scopes copied, audience chosen by caller:** no narrowing; the exchanged token is broader in reach than the original.
> - **24-hour lifetime:** revocation of the user's token does not propagate, so a day of access after offboarding.
> - **No `act`:** every exchange is impersonation; downstream logs cannot show which service acted, and policies cannot restrict callers.
> - **Signature and expiry only downstream:** no audience or scope checks, so tokens for one service work at all of them.
> - **Better design:** authenticated STS clients, subject token audience must include the caller, scope intersection, target-specific audience, `act` by default, impersonation only for approved clients with audit, lifetimes of minutes, and downstream checks of `iss`, `aud`, `exp`, `scope` and `act.sub`.

## Common interview and system-design question

*"How should microservices pass user identity to each other?"* A strong answer rejects both forwarding the user's token unchanged and trusting a user-ID header from the calling service. It proposes token exchange: each hop gets a short-lived token from an STS with the user as `sub`, the calling service in `act`, the next service as `aud`, and narrowed scopes, and it lists the STS policies (client authentication, audience of the subject token, no widening, impersonation only explicitly). It mentions the costs (latency per hop, an STS to run, no automatic revocation propagation) and the cheaper alternatives (requesting several audiences up front, client credentials when no user is involved). Strong candidates distinguish delegation from impersonation and know how `act` nesting works.

## What to build next

Do exercise 2: publishing a JWKS and having the downstream fetch it turns the toy STS into something with the shape of a real issuer. Then read [[09 - Introspection and Revocation]], which explains the introspection calls the STS relied on in every step.

**Next:** [[09 - Introspection and Revocation]]
