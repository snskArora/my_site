#iam-ory #protocols #hydra

# Service-to-service authentication patterns

> [!abstract] What you will learn
> - The main patterns for one service authenticating to another: network trust, shared keys, mTLS with workload identity, OAuth client credentials, platform tokens, and gateway enforcement, with what each proves and where each fails.
> - How to carry a user's context across service calls safely: forwarding the user's token, token exchange (RFC 8693), and gateway-minted internal tokens, plus the confused deputy problem.
> - OAuth 2.0 client credentials with `private_key_jwt` client authentication in Ory Hydra v26.2.0, with audiences and scopes, captured end to end with a resource server that introspects every token.
> - What Hydra enforces and what it leaves to the resource server: allowed audiences and scopes per client, assertion replay protection, revocation and key rotation; but no binding between a scope and an audience, and empty-audience tokens.
> - A decision table that ties this sub-module together.

## The problem

The reports service calls the billing API; the billing API calls the payments provider; a nightly job calls both. Each callee must answer "who is calling, and may they do this?", and sometimes also "on whose behalf?". The earlier chapters gave workloads identities: platform tokens ([[02 - Kubernetes ServiceAccount Tokens]], [[03 - CI and CD Workload Identity Federation]]) and certificates ([[04 - mTLS and SPIFFE]]). This chapter compares the ways to use those identities on each call, and works through the one most Ory deployments use: OAuth client credentials with Hydra.

## The patterns

| Pattern | What the callee learns | Strengths | Weaknesses |
|---|---|---|---|
| **Network trust** ("it came from inside the cluster") | Only the source address | No work | Any compromised pod is trusted; no attribution; breaks with any proxy |
| **Shared API key** | "Someone with the key" | Simple | No per-caller identity, leaks, painful rotation ([[01 - Machine Identity Basics]], [[15 - API Keys and Service Credentials]]) |
| **mTLS with workload identity** | The caller's SPIFFE ID, proven with a key that never leaves it | Mutual, not replayable, no bearer tokens | Needs a CA and rotation (SPIRE or a mesh); ends at TLS-terminating proxies; carries no scopes |
| **OAuth client credentials** | Client ID, granted scopes and audience, from an authorization server | Central policy, scopes, audiences, revocation, standard tooling | Bearer token unless sender-constrained; the client needs a credential (prefer a key pair) |
| **Platform token directly** (ServiceAccount token, CI OIDC token, JWT-SVID) | The platform's statement of the workload's identity | No extra credential at all | Verifier must understand each platform; claims vary; no scopes |
| **Gateway or sidecar enforcement** | Whatever the gateway verified, passed as headers or an internal token | One place to enforce; services stay simple | Services must trust only the gateway; bypassing it bypasses everything ([[08 - API Gateway Authorization]]) |

These combine. A common robust layering is mTLS between workloads for transport identity, plus OAuth access tokens with narrow audiences and scopes for application-level authorization, plus a permission check (for example in Keto) for fine-grained decisions ([[07 - Fine-Grained Permissions with Keto]]).

### OAuth client credentials, properly

The client credentials grant lets a client get a token "using only its client credentials", and "MUST only be used by confidential clients"; a refresh token "SHOULD NOT be included" ([RFC 6749 §4.4](https://www.rfc-editor.org/rfc/rfc6749#section-4.4)). Three choices make it strong:

- **Asymmetric client authentication.** RFC 9700 recommends it: "It is RECOMMENDED to use asymmetric cryptography for client authentication, such as mutual TLS for OAuth 2.0 [RFC8705] or signed JWTs ("Private Key JWT")", because then "authorization servers do not need to store sensitive symmetric keys" ([RFC 9700 §2.5](https://www.rfc-editor.org/rfc/rfc9700#section-2.5)). With `private_key_jwt`, the client signs a short-lived assertion with its private key for each token request.
- **Audience restriction.** "access tokens SHOULD be audience-restricted to a specific resource server or, if that is not feasible, to a small set of resource servers" ([RFC 9700 §2.3](https://www.rfc-editor.org/rfc/rfc9700#section-2.3)), and each resource server checks that it is the audience ([[03 - Resource Indicators and Audience]]).
- **Narrow scopes and short lifetimes**, so a leaked token is worth little.

## Carrying the user's context

When the reports service calls billing *for Asha*, billing may need to know both the calling service and the user. Options:

```mermaid
flowchart TD
    U["Asha's access token (aud reports)"] --> R["reports service"]
    R -->|"A: forward Asha's token"| B1["billing: sees aud reports, must reject or must accept tokens for others"]
    R -->|"B: token exchange (RFC 8693): new token aud billing, sub Asha, act reports"| B2["billing: correct audience, knows both parties"]
    R -->|"C: own client-credentials token plus user ID in a signed claim or header"| B3["billing: trusts reports to assert the user"]
```

- **A. Forward the user's token.** Simple, but either billing accepts tokens whose audience is someone else (any service that receives a user token can then replay it to billing), or the original token must list every downstream audience. Both weaken audience restriction.
- **B. Token exchange.** The reports service exchanges the user's token for a new one for billing, carrying the user as subject and the service as actor ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693)). This is the clean answer. **Hydra v26.2.0 does not implement it** ([[08 - Token Exchange]]).
- **C. Service token plus asserted user.** reports authenticates as itself (client credentials or mTLS) and states the user in a signed claim or a header. billing must then trust reports to tell the truth about the user, so its authorization must limit what reports can do for any user.
- **Gateway-minted tokens.** A gateway such as Oathkeeper validates the user's session or token at the edge and mints a short-lived internal JWT for the upstream service ([[01 - What Oathkeeper Is]]). Services verify the gateway's signature and audience.

**The confused deputy.** Whatever the pattern, a service that acts on behalf of users with its own broad privileges can be tricked into using them for the wrong user. Billing must authorize the *combination*: this service, acting for this user, on this resource.

## Seeing it: client credentials with `private_key_jwt` in Hydra

The demo runs Hydra v26.2.0 (in memory, access tokens valid for five minutes) on 127.0.0.1:20895 and 20896 and a Go program (Go 1.27, standard library) that:

1. Registers the orders service as an OAuth client with an elliptic-curve (EC) public key, `token_endpoint_auth_method: private_key_jwt`, allowed scopes `reports.read billing.charge` and allowed audiences `https://api.example.com/reports` and `https://api.example.com/billing`.
2. Requests tokens: valid and invalid combinations, a replayed assertion, Mallory's key, the generated client secret, and no audience.
3. Runs a reports API on 127.0.0.1:20897 that introspects every token and checks active, audience and scope.
4. Revokes a token, then rotates the client's key.

The client assertion and the resource server's checks (excerpt from `main.go`; `...` and the `/* ... */` comments stand for elided lines):

```go
// assertion builds the private_key_jwt client assertion (RFC 7523 section 2.2, OIDC Core section 9).
func assertion(k key, clientID, jti string) string {
	now := time.Now().Unix()
	return k.sign(map[string]any{"iss": clientID, "sub": clientID, "aud": tokenURL, "jti": jti, "iat": now, "exp": now + 60})
}

func reportsAPI(w http.ResponseWriter, r *http.Request) {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	...
	_, in := post(admin+"/admin/oauth2/introspect", url.Values{"token": {tok}}, nil)
	if in["active"] != true { /* 401 */ }
	if !slices.Contains(aud, reports) { /* 403 audience */ }
	if !slices.Contains(strings.Fields(fmt.Sprint(in["scope"])), "reports.read") { /* 403 scope */ }
	fmt.Fprintf(w, "200 report for %s ...", in["sub"])
}
```

The token request sends `grant_type=client_credentials`, `scope`, one `audience` parameter per audience, `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and the assertion.

> [!warning] Toy code
> The program signs JWTs by hand to show the assertion's contents, and the reports API introspects on every request without caching. Use a maintained OAuth client library, and cache introspection results for a short time (bounded by the token's `exp`) in real services.

`run.sh` builds the program into a temporary directory, starts Hydra, runs the program, and stops Hydra; keys exist only in memory.

Output (Hydra built from the v26.2.0 tag, Go 1.27.4, captured 2026-11-29; a second run was identical except for token values):

```text
== 1. Register the orders service as an OAuth client: a public key, no shared secret
  POST /admin/clients -> 201 client_id=orders auth=private_key_jwt scope="reports.read billing.charge" audience=[https://api.example.com/reports https://api.example.com/billing] client_secret set: true

== 2. Token requests
  reports.read for the reports API               200 access_token ory_at_bduLv9eDD... expires_in=299 scope="reports.read"
  billing.charge for the billing API             200 access_token ory_at_fDhThQ6_x... expires_in=299 scope="billing.charge"
  billing.charge, audience reports               200 access_token ory_at_D6LxMazNB... expires_in=299 scope="billing.charge"
  audience payroll (not allowed for this client) 400 invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Requested audience 'https://api.example.com/payroll' has not been whitelisted by the OAuth 2.0 Client.
  scope admin (not allowed for this client)      400 invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 2.0 Client is not allowed to request scope 'admin'.
  the client assertion a1 replayed               400 jti_known: The jti was already used. Claim 'jti' from 'client_assertion' MUST only be used once.
  assertion signed by Mallory's key, same kid    401 invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). Unable to verify the integrity of the 'client_assertion' value.
  the returned client_secret, client_secret_post 401 invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). The OAuth 2.0 Client supports client authentication method 'private_key_jwt', but method 'client_secret_post' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_post'.
  no audience requested                          200 access_token ory_at_Q3XexbCrU... expires_in=299 scope="reports.read"

== 3. Calls to the reports API (it introspects every token)
  token for reports, scope reports.read          200 report for orders (client_id=orders, aud=[https://api.example.com/reports], scope="reports.read")
  token for billing                              403 audience [https://api.example.com/billing] does not include https://api.example.com/reports
  token for reports, but scope billing.charge    403 scope "billing.charge" lacks reports.read
  token with no audience                         403 audience [] does not include https://api.example.com/reports
  no token                                       401 no bearer token
  introspection of the first token: sub=orders client_id=orders aud=[https://api.example.com/reports] scope="reports.read" token_use=access_token exp-iat=300s

== 4. Revocation (RFC 7009), authenticated with a fresh client assertion
  POST /oauth2/revoke -> 200
  the revoked token                              401 token not active
  the billing token (not revoked)                403 audience [https://api.example.com/billing] does not include https://api.example.com/reports

== 5. Key rotation: add a new key, then remove the old one
  PATCH jwks = [old, new] -> 200
  token with the new key                         200 access_token ory_at_9lthVtYFA... expires_in=299 scope="reports.read"
  token with the old key                         200 access_token ory_at_VdrUalry6... expires_in=299 scope="reports.read"
  PATCH jwks = [new] -> 200
  token with the old key after removal           400 invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The JSON Web Token uses signing key with kid 'orders-2026-11', which could not be found.
```

### Reading the output

**Registration.** Hydra stored the public key and the client's allowed scopes and audiences. It also generated and returned a `client_secret`, even though the client authenticates with a key. The secret is not usable: presenting it with `client_secret_post` failed because Hydra enforces the registered `token_endpoint_auth_method`. Discard it rather than store it.

**What Hydra enforced at the token endpoint.**

- Audiences and scopes outside the client's registration were refused (`payroll`, `admin`).
- A replayed client assertion was refused with `jti_known`.
- An assertion signed by Mallory's key, even with the right `kid`, failed signature verification.

**What Hydra did not enforce.**

- `billing.charge` with audience `reports` was issued: Hydra checks scopes and audiences separately against the client's lists and does not know which scope belongs to which API.
- A token with **no audience** was issued.

The reports API caught both (403), because it checked audience and scope itself. A resource server that checks only `active` would have accepted a billing-scoped token, or an audience-less token, as a reports token.

**Introspection.** The token's `sub` and `client_id` are both `orders` (there is no user in client credentials), `aud` is exactly what was requested, and the lifetime is 300 s. The resource server sees revocation immediately: after `POST /oauth2/revoke` (authenticated with a fresh assertion), the token was `not active`, while the other token was unaffected.

**Key rotation.** Registering both keys let old and new assertions work during a rollout; removing the old key made it fail by `kid`. Because the client holds only a private key and Hydra only a public key, rotation never involves sharing a secret.

> [!danger] Production-critical: the resource server owns the audience and scope checks
> Hydra v26.2.0 will issue a token with any allowed scope for any allowed audience, and a token with no audience at all. Every resource server must check that its own identifier is in `aud` and that the scope it needs is present, in addition to `active` or signature and expiry.

## How it looks in Ory

| Need | Ory v26.2.0 |
|---|---|
| Service credentials | Hydra OAuth clients with `private_key_jwt` (or `client_secret_basic` and `client_secret_post`); `jwks` inline or `jwks_uri` ([[06 - Client Credentials]]) |
| Audience restriction | Per-client `audience` allow-list; the request's `audience` parameter; RFC 8707 `resource` is not supported ([[03 - Resource Indicators and Audience]]) |
| Token validation | Introspection at the admin API (`/admin/oauth2/introspect`, unauthenticated, so keep it on a private network), or JWT access tokens validated offline against Hydra's JWKS (JSON Web Key Set; [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]) |
| Revocation | `/oauth2/revoke` by the client; admin deletion of the client |
| mTLS client authentication or certificate-bound tokens (RFC 8705) | Not supported ([[04 - mTLS and SPIFFE]]) |
| DPoP sender-constrained tokens | Not supported ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]) |
| Token exchange for user delegation (RFC 8693) | Not supported ([[08 - Token Exchange]]) |
| Platform tokens to Hydra tokens | JWT bearer grant with static keys per issuer ([[02 - Kubernetes ServiceAccount Tokens]], [[03 - CI and CD Workload Identity Federation]]) |
| Edge enforcement and internal tokens | Oathkeeper authenticators and the `id_token` mutator ([[02 - Oathkeeper Rules]]) |
| Fine-grained service permissions | Keto, with the service's client ID as subject |

## In the homelab

The homelab's services today trust the network and their own logins (Grafana, Airflow) rather than service credentials. When the capstone adds Hydra, a natural first service-to-service use is a machine client per automated caller (for example a job that queries the metrics API), with `private_key_jwt`, a narrow audience and scope, and short tokens, and an API or gateway that checks audience and scope. Which calls to protect, and how, are decisions for you ([[13 - Operating Identity in the Homelab]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| A token for one API works at another | The resource server does not check `aud`, or tokens are minted without an audience |
| A service can do more than intended at an API | Scope not checked, or scopes and audiences combined freely at issue time |
| Client secret found in a repository or image | `client_secret_*` methods with secrets in configuration; use `private_key_jwt` |
| Intermittent `jti_known` | A client reuses an assertion (cached by mistake, or retries with the same `jti`) |
| Outage during key rotation | Old key removed before all instances switched; register both first |
| A user's token replayed between services | Forwarding user tokens with broad or missing audiences |
| A service performs actions for the wrong user | Confused deputy: user asserted by the caller without authorization of the combination |
| Introspection endpoint reachable from untrusted networks | Hydra's admin API exposed; it has no authentication of its own |

## Debugging

- **Introspect the token** the callee received and compare `aud`, `scope`, `client_id` and `exp` with what the callee requires.
- **Decode the client assertion** on a failed token request: `iss` and `sub` equal the client ID, `aud` equals the token URL, fresh `jti`, short `exp`, and a `kid` that is registered.
- **Read Hydra's error description**: it names the unregistered audience or scope, the replayed `jti`, or the unknown `kid`.
- **Check the registered auth method** when a client "suddenly" fails after a change of library: Hydra enforces `token_endpoint_auth_method` exactly.

## When to use which pattern

| Situation | Pattern |
|---|---|
| Services inside one platform, a mesh already present | mTLS from the mesh plus authorization policy on SPIFFE IDs |
| Calls to OAuth-protected APIs, central policy wanted | Hydra client credentials, `private_key_jwt`, one audience per token, narrow scopes, short lifetime |
| Workload on Kubernetes calling an in-cluster API | Projected ServiceAccount token with an audience, verified with TokenReview |
| CI pipeline deploying | CI OIDC token validated with claim conditions, or federated to cloud credentials |
| Service acting for a user | Token exchange where available; with Hydra, gateway-minted internal tokens or service token plus asserted user with authorization on the combination |
| Third-party API that only takes API keys | Per-consumer key in a secret store, with an owner and rotation |
| Anything | Not network trust alone |

## Key takeaways

- Choose service authentication by what the callee must learn: transport identity (mTLS), application authorization (OAuth scopes and audiences), or platform identity (platform tokens). Layering them is common.
- With OAuth client credentials, prefer `private_key_jwt`, one audience per token, narrow scopes and short lifetimes.
- Hydra v26.2.0 enforces per-client scope and audience lists, assertion replay protection, revocation and key rotation, but issues any allowed scope for any allowed audience and allows empty audiences.
- Resource servers must check `aud` and scope themselves, every time.
- User delegation needs token exchange (not in Hydra) or a carefully designed alternative; watch for the confused deputy.
- Hydra has no mTLS client authentication, DPoP or RFC 8707 support, so sender constraint and resource indicators must come from elsewhere.

## Common misconceptions

- **"Inside the cluster is trusted."** One compromised pod then trusts itself into everything.
- **"Client credentials means a client secret."** Use a key pair with `private_key_jwt`.
- **"If Hydra issued it, it is valid for my API."** Only if its audience is you and its scope covers the action.
- **"Forwarding the user's token is the same as delegation."** It weakens audience restriction; token exchange is the standard way.
- **"mTLS makes OAuth unnecessary."** mTLS says who is calling; OAuth scopes and audiences (or another policy) say what they may do.

## Self-check questions

1. What does each of mTLS, OAuth client credentials and a platform token tell the callee?
2. Why did Hydra issue a `billing.charge` token for the reports audience, and what stopped it from working?
3. What did Hydra return as `client_secret`, and why can it not be used?
4. How did the reports API learn about the revocation, and when would it not?
5. Why register both keys before removing the old one?
6. Why is forwarding a user's access token to a downstream service risky, and what are the alternatives with Hydra v26.2.0?

> [!success]- Answers
> 1. mTLS: the caller's workload identity (for example a SPIFFE ID), proven by a key in the handshake. Client credentials: the client ID plus granted scopes and audience, issued by the authorization server. Platform token: the platform's statement of the workload's identity (ServiceAccount, repository and workflow, SPIFFE ID).
> 2. Hydra checks the requested scope and audience separately against the client's allowed lists and has no mapping of scopes to APIs. The reports API rejected it because the scope lacked `reports.read`.
> 3. A generated secret, returned at registration. Hydra enforces the registered `token_endpoint_auth_method` (`private_key_jwt`), so `client_secret_post` with that secret fails with `invalid_client`.
> 4. It introspects every token at Hydra, which reported the revoked token inactive. A resource server that validates JWT access tokens offline, or caches introspection results, would keep accepting it until expiry or cache expiry.
> 5. So that instances still using the old key keep working while new ones switch; removing it first would make every not-yet-updated instance fail.
> 6. The downstream service must accept a token whose audience is another service (or the token must carry many audiences), so any service receiving user tokens can replay them. With Hydra: gateway-minted internal tokens (for example Oathkeeper's `id_token` mutator) or the calling service's own token plus an asserted user, with authorization of the service-and-user combination.

## Exercises

1. Add a billing API to the demo and a policy that `billing.charge` is only valid with audience billing; implement it in both resource servers and show the mixed token rejected at each.
2. Switch Hydra to JWT access tokens (`strategies.access_token: jwt`), validate them offline in the reports API against Hydra's JWKS, and repeat the revocation step. What changes?
3. Use `jwks_uri` instead of an inline `jwks` for the client, served by a small HTTP server, and rotate keys by changing only that server.
4. Put Oathkeeper in front of the reports API with the OAuth2 introspection authenticator and the `id_token` mutator, and move the audience and scope checks there ([[Lab 11 - Protecting an API with Oathkeeper]]).

## What changed in your mental model?

Before: service-to-service authentication is an API key or "it is internal". After: there is a menu of patterns that answer different questions (who is calling, what may it do, for whom), usually layered. OAuth client credentials with `private_key_jwt` in Hydra gives central, revocable, rotatable machine credentials, but the resource server must still enforce audience and scope, and user delegation needs a design Hydra does not provide out of the box.

## Can you explain this to a teammate?

A teammate's API accepts any token that introspects as `active`. Using section 3 of the output, explain in two minutes which tokens that lets in and the two lines of code to add.

## Red-team this design

> Every internal service has one OAuth client with `client_secret_basic`, allowed every scope and every audience. Tokens are requested without an audience and are valid for 24 hours. APIs check only `active` via introspection, through Hydra's admin API exposed on the shared internal network. The reports service forwards users' access tokens to billing.

What can go wrong?

> [!success]- Discussion
> - **Shared secrets in configuration** leak like any static secret; use `private_key_jwt`.
> - **Every scope, every audience, no audience requested**: any service's token works at every API with every permission; a single compromised service compromises all.
> - **24-hour tokens** stay useful long after a leak, and with JWT access tokens could not be revoked at all.
> - **Active-only checks**: no audience or scope enforcement, as section 3 shows.
> - **Admin API on the shared network**: anyone there can create clients, issue tokens through other grants, and introspect or revoke arbitrary tokens.
> - **Forwarded user tokens**: billing accepts tokens not meant for it, so any service holding a user token can act as that user at billing.
> - **Fix**: per-service clients with keys, minimal scopes and one audience each, short lifetimes, resource-side audience and scope checks, a private admin network, and gateway-minted or exchanged tokens for user context.

## Common interview and system-design question

*"Design authentication and authorization between 30 microservices, some of which act on behalf of end users."* A strong answer gives every workload an attested identity (mesh or SPIFFE mTLS, or platform tokens), uses an authorization server for OAuth client credentials with asymmetric client authentication, one audience per token, narrow scopes and short lifetimes, enforces audience and scope at every resource server, and handles user context with token exchange or gateway-minted internal tokens while authorizing the service-and-user combination to avoid confused deputies. Strong candidates discuss revocation versus offline validation, key rotation, and which pieces their chosen product (Hydra here) does not provide.

## What to build next

This completes the protocols module. Module 04 starts with [[01 - The Ory Ecosystem Map]], which places Kratos, Hydra, Keto, Oathkeeper and Polis side by side. [[Lab 18 - Workload Identity]] combines this sub-module's pieces in one lab.

**Next:** [[01 - The Ory Ecosystem Map]]
