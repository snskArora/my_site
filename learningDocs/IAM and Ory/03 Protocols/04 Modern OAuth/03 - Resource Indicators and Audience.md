#iam-ory #protocols #hydra

# Resource indicators and audience

> [!abstract] What you will learn
> - What the audience of an access token is, and why a token without one is a skeleton key for every API that trusts the issuer.
> - How a client tells the authorization server which API a token is for: the standard `resource` parameter (RFC 8707) versus the `audience` parameter that Hydra and others use.
> - The audience rules in RFC 9700 and RFC 9068, including what the server must do when the client names no resource.
> - The refresh-token pattern RFC 8707 enables: one grant, one narrow access token per API.
> - What Ory Hydra v26.2.0 does, probed live: `resource` ignored, `aud` empty unless requested, and an allow-list match that admits any path below an allowed URL.
> - How resource servers must check `aud`, and what happens to the API that does not.

## The problem

Asha's budgeting app needs to read her reports and initiate payments. Both APIs trust tokens from `auth.example.com`. If the app receives one access token and sends it to both, then anything that sees that token can use it at both: a compromised reports service, a logging pipeline, a malicious third-party "reports" endpoint the app was tricked into calling. RFC 6750 §5.2 already warned about this "token redirect" and prescribed putting the intended recipients inside the token.

The intended recipient of a token is its **audience**. In a JSON Web Token (JWT) it is the `aud` claim ([[11 - JWT Anatomy]]); in a token introspection response ([[09 - Introspection and Revocation]]) it is the `aud` member. A resource server that receives a token whose audience does not include itself must refuse it. That one check turns a stolen token from a skeleton key into a key for one door.

Two questions remain. How does the authorization server know which API the client wants a token for? And what goes into `aud` when the client does not say?

## The rules

RFC 9700 §2.3 makes audience restriction a SHOULD for the server and a MUST for the resource server:

> "access tokens SHOULD be audience-restricted to a specific resource server or, if that is not feasible, to a small set of resource servers. … every resource server is obliged to verify, for every request, whether the access token sent with that request was meant to be used for that particular resource server. If it was not, the resource server MUST refuse to serve the respective request."

§4.10.2 explains the phishing angle: if the audience is the URL the client actually sends requests to, then a token phished by a counterfeit resource server carries the counterfeit's URL as audience, and "the resource server will detect the mismatch (wrong audience) and refuse to serve the request".

For JWT access tokens, [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068) (the JWT profile for OAuth access tokens) is stricter:

- `aud` is **REQUIRED** (§2.2).
- If the request has a `resource` parameter, "the resulting JWT access token "aud" claim SHOULD have the same value" (§3).
- If it does not, "the authorization server MUST use a default resource indicator in the "aud" claim", inferred from the scope where possible (§3).
- The resource server "MUST validate that the "aud" claim contains a resource indicator value corresponding to an identifier the resource server expects for itself" (§4).
- To prevent cross-JWT confusion, servers "MUST use a distinct identifier as an "aud" claim value to uniquely identify access tokens issued by the same issuer for distinct resources" (§5).

## Resource indicators: the `resource` parameter

[RFC 8707](https://www.rfc-editor.org/rfc/rfc8707) (February 2020) adds one parameter to authorization and token requests:

> "resource: Indicates the target service or resource to which access is being requested. Its value MUST be an absolute URI … The URI MUST NOT include a fragment component. It SHOULD NOT include a query component … Multiple "resource" parameters MAY be used to indicate that the requested token is intended to be used at multiple resources." (§2)

The client "SHOULD use the base URI of the API", for example `https://api.example.com/app/` when several applications share a host (§2). The server "SHOULD audience-restrict issued access tokens to the resource(s) indicated", and rejects unknown or malformed resources with the new error `invalid_target`.

RFC 8707 also explains why this is not the same as scope: scopes are "typically about what access is being requested rather than where that access will be redeemed" (§1). `read` could mean read email or read files; `resource` says which service.

### One grant, many narrow tokens

The most useful pattern is in §2.2. In the authorization request the client lists every resource the user is approving (`resource=https://api.example.com/payments&resource=https://api.example.com/reports`). The refresh token covers the whole grant. Each time the client needs an access token, it names one resource, and the server issues a token for that resource only:

```mermaid
sequenceDiagram
    participant C as Budget app
    participant AS as auth.example.com
    participant P as api.example.com/payments
    participant R as api.example.com/reports
    C->>AS: authorize ... resource=.../payments resource=.../reports
    AS-->>C: code, then refresh token for both resources
    C->>AS: refresh, resource=.../payments
    AS-->>C: access token, aud=.../payments
    C->>P: Bearer token (aud=payments)
    C->>AS: refresh, resource=.../reports
    AS-->>C: access token, aud=.../reports
    C->>R: Bearer token (aud=reports)
    Note over P,R: Each API refuses the other API's token
```

The RFC calls this "downscoping": "the authorization server should downscope the scope value associated with an access token to the value the respective resource is able to process and needs to know" (§2.2). It limits damage and also privacy: the reports API never learns that Asha uses the payments API.

### The `audience` parameter

Before RFC 8707, many servers invented their own parameter. Hydra (through the fosite library) uses `audience`, the name RFC 8693 (Token Exchange, [[08 - Token Exchange]]) defines for "the logical name of the target service" as opposed to `resource`'s URI. The behaviour is similar: the client asks, the server checks the request against the client's allow-list and puts the values into `aud`. The parameter name is what differs, and that matters for interoperability: a client library that sends RFC 8707 `resource` to Hydra gets no audience at all, silently.

## What each party trusts

| Party | Trusts | Must check |
|---|---|---|
| Authorization server | The client's registered allow-list of audiences or resources | That each requested resource is absolute, known and allowed for this client and grant |
| Client | Its own knowledge of which API it is about to call | That it asks for one resource per token when it calls several APIs |
| Resource server | The issuer's signature and its own identifier | That `aud` contains its identifier, exactly, on every request |
| Mallory (with a stolen token) | That some API skips the audience check | Nothing: she just tries the token everywhere |

## Seeing it, part 1: audience in Hydra v26.2.0

The demo in `demos/03-protocols/04-03-audience/` starts Hydra with `strategies.access_token: jwt` so the `aud` claim is visible, registers a client whose audience allow-list is `https://api.example.com/payments` and `https://api.example.com/reports`, and requests client-credentials tokens with different parameters. It then hands some of the tokens to three in-process resource servers: a payments API and a reports API that check `aud`, and a "legacy" API that checks only signature and expiry. Finally it starts two authorization code flows, one with `resource=` and one with `audience=`, and records what the consent app is told.

The resource servers share one function (`main.go`):

```go
// rs is what each API does with an incoming token. checkAud=false is the common bug.
func rs(name, self string, checkAud bool, jwt string, keys []any) string {
	if !verifyRS256(jwt, keys) {
		return "401 bad signature"
	}
	c := claims(jwt)
	if int64(c["exp"].(float64)) <= time.Now().Unix() {
		return "401 expired"
	}
	if checkAud && !slices.Contains(audList(c), self) {
		return "401 invalid_token (wrong aud)"
	}
	return "200 accepted"
}
```

`verifyRS256` fetches Hydra's JSON Web Key Set (JWKS) and checks the signature with the key named by `kid`. The comparison is exact string equality, as RFC 9068 §4 intends.

Output of part 1 (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
######## Part A: Hydra v26.2.0
== Client registered with audience allow-list ["https://api.example.com/payments","https://api.example.com/reports"]

== client_credentials token requests (strategies.access_token: jwt)
  A1   (no resource or audience parameter)                            -> HTTP 200, aud=[]
  A2   resource=https://api.example.com/payments                      -> HTTP 200, aud=[]
  A3   audience=https://api.example.com/payments                      -> HTTP 200, aud=["https://api.example.com/payments"]
  A4   audience=https://api.example.com/payments https://api.example.com/reports -> HTTP 200, aud=["https://api.example.com/payments","https://api.example.com/reports"]
  A5   audience=https://api.example.com/admin                         -> HTTP 400 invalid_request (Requested audience 'https://api.example.com/admin' has not been whitelisted by the OAuth 2.0 Client.)
  A6   audience=https://api.example.com/payments/refunds/admin        -> HTTP 200, aud=["https://api.example.com/payments/refunds/admin"]
  A7   audience=https://api.example.com/payments-archive              -> HTTP 400 invalid_request (Requested audience 'https://api.example.com/payments-archive' has not been whitelisted by the OAuth 2.0 Client.)
  A8   audience=https://API.example.com/payments                      -> HTTP 400 invalid_request (Requested audience 'https://API.example.com/payments' has not been whitelisted by the OAuth 2.0 Client.)
  A1 claims: {"aud":[],"client_id":"<client_id>","exp":"...","ext":{},"iat":"...","iss":"http://127.0.0.1:20520","jti":"...","nbf":"...","scp":["payments:write"],"sub":"<client_id>"}

== Resource servers receiving those tokens
       payments API (checks aud)        reports API (checks aud)         legacy API (no aud check)
  A1   401 invalid_token (wrong aud)    401 invalid_token (wrong aud)    200 accepted
  A3   200 accepted                     401 invalid_token (wrong aud)    200 accepted
  A4   200 accepted                     200 accepted                     200 accepted
  A6   401 invalid_token (wrong aud)    401 invalid_token (wrong aud)    200 accepted

== Authorization code flow: what the consent app is told
  A9 resource=  https://api.example.com/reports                  -> code issued; consent request requested_access_token_audience=[]
  A10 audience= https://api.example.com/reports                  -> code issued; consent request requested_access_token_audience=["https://api.example.com/reports"]
```

### Reading part 1

- **No parameter, no audience (A1).** The token's `aud` is an empty array. RFC 9068 requires `aud` and a default resource indicator when the client names none; Hydra issues neither. Every API that skips the audience check accepts this token (the legacy column), and every API that does the check rejects it. Hydra's own JWT header for access tokens is also `typ: JWT`, not RFC 9068's `at+jwt` ([[11 - JWT Anatomy]]), so Hydra does not claim to implement that profile.
- **`resource` is ignored (A2, A9).** The RFC 8707 parameter produced no audience and no error, at the token endpoint and at the authorization endpoint. A search of the Hydra v26.2.0 source, including its bundled fosite library, finds no handling of a `resource` parameter; the only audience input is `audience` (`fosite/audience_strategy.go` `GetAudiences`).
- **`audience` works (A3, A4, A10),** including several values separated by spaces, and the consent app sees them as `requested_access_token_audience`. The consent app then decides what to grant with `grant_access_token_audience`.
- **Not allow-listed means refused (A5),** with `invalid_request` rather than RFC 8707's `invalid_target`.
- **The allow-list matches path prefixes (A6, A7).** `https://api.example.com/payments/refunds/admin` was accepted because it lies below the allowed `https://api.example.com/payments`; `payments-archive` was refused because the match respects path segments. This is `DefaultAudienceMatchingStrategy` in `fosite/audience_strategy.go`, which Hydra selects in `fositex/config.go` `GetAudienceStrategy`. fosite also has an `ExactAudienceMatchingStrategy`, but Hydra does not expose a setting to choose it. The token carries the longer URL, so an API that checks `aud` exactly rejects it (A6 row); an API that checks `aud` by prefix, or a gateway routing on it, would not.
- **Host case matters (A8).** `API.example.com` was refused: no normalisation, which is the safe direction.
- **The table at the bottom is the whole chapter.** The same signed, unexpired token is accepted or refused depending only on whether the API checks `aud`. A1 and A6 tokens open the legacy API although nobody intended them for it.

## Seeing it, part 2: RFC 8707 implemented minimally

Part 2 is a toy authorization server in Go that implements the `resource` rules: absolute URI, no fragment, known to the server, and, for refresh requests, part of the original grant. A demo grant stands in for the authorization code flow, so the output can focus on the refresh pattern.

> [!warning] Toy code
> There is no user, no client authentication and no consent; the "demo grant" approves whatever resources are asked for. It shows the RFC 8707 checks only.

```go
func (a *toyAS) checkResources(rs []string, within []string) string {
	for _, r := range rs {
		u, err := url.Parse(r)
		switch {
		case err != nil || !u.IsAbs():
			return fmt.Sprintf("resource %q is not an absolute URI", r)
		case u.Fragment != "" || strings.Contains(r, "#"):
			return fmt.Sprintf("resource %q has a fragment", r)
		case !a.allowed[r]:
			return fmt.Sprintf("resource %q is unknown to this server", r)
		case within != nil && !slices.Contains(within, r):
			return fmt.Sprintf("resource %q was not part of the original grant", r)
		}
	}
	return ""
}
```

On a refresh request, an empty `resource` means "everything in the grant"; otherwise each named resource must be in the grant, and the new token's `aud` is exactly what was named.

Output of part 2 (Go 1.27.4, captured 2026-11-29; identical across two runs):

```text
######## Part B: toy authorization server implementing RFC 8707 (Go standard library)
== Grant: Asha approves the app for payments and reports
  B1   grant_type=urn:example:demo-grant resource=https://api.example.com/payments resource=https://api.example.com/reports -> HTTP 200, aud=["https://api.example.com/payments","https://api.example.com/reports"]

== One refresh token, one narrow access token per API (RFC 8707 Section 2.2)
  B2   refresh resource=https://api.example.com/payments                  -> HTTP 200, aud="https://api.example.com/payments"
  B3   refresh resource=https://api.example.com/reports                   -> HTTP 200, aud="https://api.example.com/reports"
  B4   refresh resource=https://api.example.com/admin                     -> HTTP 400 invalid_target (resource "https://api.example.com/admin" was not part of the original grant)
  B5   refresh resource=payments                                          -> HTTP 400 invalid_target (resource "payments" is not an absolute URI)
  B6   refresh resource=https://api.example.com/payments#frag             -> HTTP 400 invalid_target (resource "https://api.example.com/payments#frag" has a fragment)
  B7   refresh (no resource)                                              -> HTTP 200, aud=["https://api.example.com/payments","https://api.example.com/reports"]
```

### Reading part 2

- **B2 and B3 are the pattern.** One refresh token produced a payments-only token and a reports-only token. Each API will refuse the other's token, so a leak from the reports side never reaches payments.
- **B4: the grant is the ceiling.** The admin API is a resource the server knows, but Asha never approved it, so refresh cannot reach it.
- **B5, B6: syntax rules from RFC 8707 §2.** A bare name and a URI with a fragment are `invalid_target`.
- **B7: asking for nothing returns the full grant,** which is legal but loses the benefit. Clients should name the resource every time.

## How it looks in Ory

| Question | Hydra v26.2.0 |
|---|---|
| Request parameter | `audience` (space-separated or repeated); RFC 8707 `resource` is ignored |
| Where the allow-list lives | Client field `audience` (`POST /admin/clients`) |
| Matching | Same scheme and host, path equal or below an allowed path (`DefaultAudienceMatchingStrategy`) |
| Default when nothing is requested | Empty `aud` |
| Authorization code flow | Requested audiences appear as `requested_access_token_audience` in the consent request; the consent app grants with `grant_access_token_audience` |
| Where the audience appears | `aud` claim in JWT access tokens; `aud` member in introspection responses (`oauth2/handler.go` `introspectOAuth2Token`) |

Two Ory components sit on the resource-server side. Ory Oathkeeper's `jwt` authenticator checks the audience only if you configure `target_audience` ([[13 - JWT Validation and Attacks]] showed it accepting tokens otherwise), and an API that introspects Hydra's opaque tokens must compare the `aud` member itself; introspection returns it but does not enforce it.

> [!danger] Production-critical
> With Hydra, an access token has no audience unless the client asks for one with `audience=` and the consent app (for user flows) grants it. Make every client request an audience, make your consent app grant only what the client is allowed, and make every resource server reject tokens whose `aud` does not contain its own identifier exactly. Register allow-list entries as specific as possible, since anything below an allowed path is accepted.

Module 02 found a related cross-token problem: Hydra's ID token was accepted as an access token by a validator that skipped the audience check ([[13 - JWT Validation and Attacks]]). An ID token's `aud` is the client ID, so an audience check stops that confusion too.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every internal API accepts every token from the issuer | Tokens issued without `aud` and APIs that do not check it |
| Client sends `resource=` but tokens have no audience | Server implements `audience`, not RFC 8707 (Hydra) |
| `invalid_request` "Requested audience … has not been whitelisted" | Audience missing from the client's allow-list, or a case or path difference |
| A token for `/payments/refunds/admin` exists although nobody registered it | Prefix matching in the allow-list |
| API rejects valid tokens after an API gateway was introduced | The API's expected identifier changed (new hostname or path) but clients still request the old audience |
| Token works at a staging API with the same identifier | Environments share an identifier; use distinct audiences per environment |

## Debugging

- **Decode the token and read `aud` first** ([[11 - JWT Anatomy]]). An empty array or a missing claim explains most "why does this token work everywhere" questions.
- **For opaque tokens, introspect:** `curl -s -X POST -d token=... http://127.0.0.1:4445/admin/oauth2/introspect` and read `aud`.
- **Check the client's allow-list:** `GET /admin/clients/{id}` returns `audience`.
- **Log the expected and received audience on every rejection** at the resource server. Without both values, audience bugs look like random `401`s.

## When to use which

| Situation | Choice |
|---|---|
| One API per authorization server | Still set `aud`; it costs nothing and blocks cross-environment and ID-token confusion |
| Several APIs trust the same issuer | Request one audience per access token; check `aud` exactly in every API |
| Client calls several APIs on behalf of one user | RFC 8707 pattern: approve all resources once, refresh one narrow token per API (on Hydra: request `audience` per token request) |
| Server supports only `audience` (Hydra) | Use `audience`; document that RFC 8707 clients must be configured to send it |
| Third-party clients | Register the narrowest allow-list possible; never a host-wide entry if the host carries other APIs |
| API gateway in front of many services | Either per-service audiences checked by each service, or a gateway that exchanges the incoming token for a per-service token ([[08 - Token Exchange]]) |

## Key takeaways

- The audience says where a token may be used. Without it, any API that trusts the issuer accepts the token.
- RFC 9700: servers SHOULD audience-restrict tokens; resource servers MUST refuse tokens not meant for them. RFC 9068: `aud` is required in JWT access tokens, with a default when the client names none.
- RFC 8707's `resource` lets a client name the API; one grant can then yield one narrow token per API.
- Hydra v26.2.0 uses `audience`, ignores `resource`, leaves `aud` empty by default, and matches its allow-list by path prefix.
- The only check that stops a misdirected token is the resource server's exact `aud` comparison.

## Common misconceptions

- **"Scopes already say which API."** Scopes say what access; the same scope string can mean different things at different services. Audience says where.
- **"Our tokens are signed, so they can only be used where we intended."** The signature says who issued the token, not who may accept it.
- **"`resource` and `audience` are the same parameter."** They play the same role but have different names and syntax; a server that knows one ignores the other.
- **"An empty `aud` means the token is valid nowhere."** It means whatever each resource server decides; an API that skips the check accepts it.
- **"Checking `aud` with `startsWith` is fine."** It reproduces the prefix-matching problem on the receiving side.

## Self-check questions

1. What does RFC 9068 require when a client requests a JWT access token without a `resource` parameter, and what did Hydra do in A1?
2. Why did A2 produce no error and no audience?
3. Explain A6: why was the audience accepted by Hydra, and why did both checking APIs reject the resulting token?
4. In part 2, what is the difference between B2 and B7, and which one should a client prefer?
5. Which Hydra component decides the granted audience in the authorization code flow?
6. Why does an audience check also stop an ID token from being used as an access token?

> [!success]- Answers
> 1. "The authorization server MUST use a default resource indicator in the "aud" claim", inferred from scope where possible (§3). Hydra issued `aud: []`.
> 2. Hydra does not implement RFC 8707; it reads only `audience`. The unknown `resource` parameter is ignored, as unknown parameters usually are.
> 3. Hydra's default audience matching accepts a requested audience whose path lies under an allowed path (`/payments/refunds/admin` under `/payments`). The token's `aud` is the longer URL, which is not exactly `https://api.example.com/payments` or `.../reports`, so both exact checks failed. Only the legacy API, which checks nothing, accepted it.
> 4. B2 named one resource and got a token for that API only; B7 named none and got a token for every resource in the grant. Prefer B2: narrower tokens limit the damage of a leak and reveal less.
> 5. The consent app: Hydra passes `requested_access_token_audience` in the consent request, and the app sets `grant_access_token_audience` when accepting.
> 6. An ID token's `aud` is the client ID. A resource server that requires its own identifier in `aud` rejects it.

## Exercises

1. Add a fourth resource server to part 1 that checks `aud` with `strings.HasPrefix`. Which tokens does it accept that the exact checker refuses?
2. In part 2, implement RFC 9068 §3's default: when no `resource` is given, map the scope `payments:write` to `https://api.example.com/payments` and reject a scope set that maps to two different defaults with `invalid_scope`.
3. Change the Hydra client's allow-list to `https://api.example.com/payments/` (trailing slash) and rerun A3 and A6. Read `DefaultAudienceMatchingStrategy` to predict the result first.
4. Run [[Lab 08 - Hydra Authorization Code with PKCE]] with `audience=` and make your consent app grant a smaller audience set than requested. Check what the token response's access token contains.
5. List every API in a system you know and write its audience identifier. Are any two identical?

## What changed in your mental model?

Before: a valid token is valid. After: a valid token is valid *somewhere*, and the audience says where. The authorization server can only write the audience the client asks for (or a default), and only the resource server can enforce it. Hydra leaves both halves to you: the client must send `audience`, the consent app must grant it, and every API must compare it exactly.

## Can you explain this to a teammate?

A teammate asks why their new internal API "just works" with tokens minted for the payments service. Using the bottom table of part 1, explain in two minutes what is missing on both sides and the two changes that fix it.

## Red-team this design

> All internal APIs trust the company's Hydra. Clients request client-credentials tokens with the scopes they need and no audience. APIs validate the JWT signature, `iss` and `exp`, then check scopes. The reports team registers its audience allow-list entry as `https://api.example.com` to "cover all our endpoints". A partner integration sends RFC 8707 `resource` parameters and is told its tokens are "audience-restricted".

What can go wrong?

> [!success]- Discussion
> - **No audience requested:** tokens carry `aud: []`; every API accepts every token that has the right scope string, and scope names collide across teams.
> - **APIs skip `aud`:** a token leaked from any service works at all of them; a compromised low-value API can replay tokens against a high-value one.
> - **Host-wide allow-list entry:** with prefix matching, the reports client can request an audience for any path on `api.example.com`, including other teams' APIs.
> - **Partner's `resource` parameters:** Hydra ignores them, so the partner's tokens have no audience at all, contrary to what the partner was told.
> - **Fix:** distinct audience identifiers per API and environment; clients send `audience` (document this for RFC 8707 clients); narrow allow-list entries; every API checks `aud` exactly and logs mismatches.

## Common interview and system-design question

*"Several microservices accept tokens from the same authorization server. How do you stop a token meant for one from being used at another?"* A strong answer introduces the audience claim; explains how clients name the target (`resource` from RFC 8707, or a server-specific `audience`); describes the one-grant, many-narrow-tokens refresh pattern; requires each service to compare `aud` exactly against its own identifier (RFC 9700 §2.3, RFC 9068 §4); mentions distinct identifiers per environment; and notes defaults when the client names nothing. Strong candidates add sender-constrained tokens as the complementary control and token exchange at a gateway for deep call chains.

## What to build next

Do exercise 2, then read [[04 - Sender-Constrained Tokens - DPoP and mTLS]]: audience limits where a stolen token works; sender-constraining stops it working for anyone but the client.

**Next:** [[04 - Sender-Constrained Tokens - DPoP and mTLS]]
