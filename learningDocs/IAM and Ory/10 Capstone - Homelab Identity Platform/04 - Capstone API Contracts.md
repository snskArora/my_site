#iam-ory #capstone #hydra

# Capstone API contracts

> [!abstract] What you will learn
> - What an API contract for an identity platform has to fix in writing: which audience a token is for, which scopes exist, which token format the API receives, how the API validates it, what it answers when validation fails, and who may call it with which grant.
> - The two separate questions every protected request answers: may this *client* act for the person (scopes, decided at Hydra), and may this *person* do this to this object (Keto or groups, decided in your API).
> - A candidate surface for your own homelab API, keyed to the identity data model of chapter 03, with scope-naming, token-format, validation-point and caller options side by side.
> - A captured contract test against Hydra and Keto v26.2.0: one API validating opaque tokens by introspection and JWT access tokens locally, receiving the same fourteen requests, including Grafana's token, ID tokens, a refresh token, a machine token without audience and a revoked token.
> - Two findings that shape the contract: Hydra issues tokens with an empty audience unless the client asks for one, and a Hydra ID token for a client whose `client_id` equals your API's audience passes signature, issuer, audience and expiry checks.
> - The scope, token-format, validation, machine-caller, CLI, lifetime, exposure and personal-token decisions, each mapped to the open decisions of chapters 01 to 03.

## The problem

Chapters 01 to 03 decided what is protected, where checks run and what is stored. They left one surface undefined: your own APIs and the tokens that reach them. Requirement R8 of [[01 - Capstone Requirements and Inventory]] asks for "API access with OAuth 2.0 and OpenID Connect (OIDC), including refresh token handling, for your own APIs, CLIs and CI". Today there are no such APIs in the lab repository; scripts that automate Airflow call `POST /auth/token` with the shared admin login (lab `pad.md`, inventory "Machines").

An API protected by OAuth 2.0 is only as safe as the agreement between the token issuer and the API. If the API checks the signature but not the audience, Grafana's access token works on it. If it checks the audience but not what kind of token it holds, a refresh token or an ID token can be replayed as an access token. If it trusts a JSON Web Token (JWT) locally, revoking a token at Hydra does nothing until the token expires. None of these are bugs in Hydra; they are holes in a contract nobody wrote down.

This chapter writes that contract as options, runs a test that pins down what Hydra v26.2.0 actually issues, and leaves the choices to you.

## What a contract fixes

A request to a protected API carries a bearer token: "any party in possession of" it can use it (RFC 6750 §1.2). The API therefore has to decide, for every request, five things in order:

| Step | Question | Decided by | Standard |
|---|---|---|---|
| 1 | Is there a token at all, in the right place? | The API | RFC 6750 §2.1 (`Authorization: Bearer`) |
| 2 | Is it a valid, unrevoked **access** token from my issuer? | Hydra (introspection) or the API (JWT validation) | RFC 7662, RFC 9068 §4 |
| 3 | Was it issued **for this API**? | The audience in the token | RFC 9700 §2.3, §4.10.2 |
| 4 | Did the person let **this client** do this? | Scopes in the token | RFC 6749 §3.3 |
| 5 | May **this person** do this to **this object**? | Keto, or groups in `metadata_public` | Your policy, no standard |

Steps 4 and 5 are different questions, and mixing them up is the most common design error. Scopes describe delegation: what the homelab CLI may do on Asha's behalf. They say nothing about what Asha herself may do. If scopes were the only check, any person who can log in could request `homelab.write` and get it; Hydra checks only that the *client* may request that scope ([[04 - Scopes, Consent and Grants]]). Keto relationships (or groups) describe what the person may do. The API needs both.

```mermaid
flowchart LR
    REQ["Request with Bearer token"] --> V{"Valid access token from Hydra?"}
    V -->|"no"| E401["401 invalid_token"]
    V -->|"yes"| AUD{"aud contains https://api.lab.sanskararora.in?"}
    AUD -->|"no"| E401
    AUD -->|"yes"| SC{"Scope required by the endpoint present?"}
    SC -->|"no"| E403S["403 insufficient_scope"]
    SC -->|"yes"| PERM{"Endpoint needs a Keto permission?"}
    PERM -->|"no"| OK["200"]
    PERM -->|"yes"| K{"Keto check for sub"}
    K -->|"allowed"| OK
    K -->|"denied"| E403P["403 forbidden"]
```

> [!info] Standard versus implementation
> Steps 1 to 4 are standards: RFC 6750 for carrying the token and the error responses, RFC 7662 for introspection, RFC 9068 for JWT access tokens, RFC 9700 for audience restriction. Step 5 is your policy. The way Hydra represents the audience (an `audience` request parameter and a per-client allow-list) is Hydra behaviour, not a standard: Hydra v26.2.0 does not implement RFC 8707 resource indicators ([[03 - Resource Indicators and Audience]]).

## The candidate API surface

The capstone has three kinds of API callers: tools that already have their own APIs (Grafana, Airflow), your own APIs, and the identity platform's own APIs. Only the second kind gets a contract here.

| API | Who calls it | Contract owner |
|---|---|---|
| Grafana HTTP API, Airflow REST API | People through the tool's UI; scripts | The tool. Grafana and Airflow validate their own sessions and tokens; how scripts get credentials for them is [[10 - Securing Your Own Tools, APIs and CLIs]] |
| Your own homelab API (candidate below) | The homelab CLI, CI, cron jobs, later a web UI | This chapter |
| Kratos, Hydra, Keto admin APIs | Named internal callers only | No tokens at all: network isolation ([[02 - Capstone Architecture Options and Trust Boundaries]], D5) |
| Kratos and Hydra public APIs | Browsers, tools, CLIs | Defined by Ory and the OAuth and OIDC specifications |

The candidate API is small on purpose. It exercises every branch of the decision flow and maps onto the Keto model of [[03 - Capstone Identity Schema and Data Model]]. The contract lives in one file, `demos/10-capstone/04-api-contracts/contract.json`, which the test program enforces:

```json
{
  "api": "homelab-api (candidate)",
  "audience": "https://api.lab.sanskararora.in",
  "issuer": "http://auth.lab.sanskararora.in:24700/",
  "endpoints": [
    {"method": "GET",  "path": "/v1/me",                    "scope": "",               "permission": ""},
    {"method": "GET",  "path": "/v1/backups",               "scope": "homelab.read",   "permission": ""},
    {"method": "POST", "path": "/v1/backups",               "scope": "homelab.write",  "permission": ""},
    {"method": "POST", "path": "/v1/dags/backup_check/runs", "scope": "homelab.write", "permission": "Dag:backup_check#trigger"},
    {"method": "POST", "path": "/v1/deployments",           "scope": "homelab.deploy", "permission": ""}
  ]
}
```

The issuer in the demo carries a port because the demo serves Hydra on plain HTTP at port 24700. In the homelab it would be `https://auth.lab.sanskararora.in/` or whichever auth hostname you choose in D3 of chapter 02. The audience is a logical name, not a URL anyone fetches; RFC 9700 §4.10.2 allows "logical names or physical addresses".

### Scopes

Chapter 03's candidate clients already named two scopes: `homelab.read` (the CLI) and `homelab.deploy` (CI). The contract adds `homelab.write`. There are three ways to name scopes, and the choice decides how much policy lives in scopes and how much in Keto.

| Option | Example | Pros | Cons |
|---|---|---|---|
| A. Coarse per API, verb-level | `homelab.read`, `homelab.write`, `homelab.deploy` | Few scopes; consent text is short; clients rarely need re-registration | A token with `homelab.write` may call every write endpoint the person is allowed to call |
| B. Per resource and action | `backups:read`, `backups:write`, `dags:trigger`, `deployments:create` | Least privilege per client; a leaked CLI token for backups cannot trigger DAGs | More scopes to register per client; every new endpoint adds a scope; Hydra's `exact` strategy means each one is listed explicitly |
| C. One scope per API, everything else in Keto | `homelab` | Simplest client registration | Scopes no longer limit what a stolen token can do; all least privilege rests on the person's permissions |

Whatever the names, two rules hold for every option. First, scopes limit clients, never people: the Keto check in step 5 still runs. Second, keep `strategies.scope: exact` (chapter 03's hardened setting): the run below shows Hydra refusing a request for `homelab.*`. Under the default `wildcard` strategy, a client *registered* with `homelab.*` may request any scope that starts with `homelab.` (`WildcardScopeStrategy` in `fosite/scope_strategy.go`), so one broad registration silently covers every scope you add later ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]).

### Audience

RFC 9700 §2.3 says access tokens "SHOULD be audience-restricted to a specific resource server", and that a resource server receiving a token not meant for it "MUST refuse to serve the respective request". In Hydra the audience works like this, as the run shows:

- A client has an `audience` allow-list (`client/client.go`, field `Audience`). `homelab-cli` and `ci-deployer` list `https://api.lab.sanskararora.in`.
- The client must **ask** for the audience with an `audience` request parameter. The consent app grants it with `grant_access_token_audience`.
- If the client does not ask, the token is issued with an **empty audience**. The run captured this for Grafana's token and for `ci-deployer` without the parameter. An API that skips the audience check accepts both.
- Asking for an audience the client does not list is refused at Hydra (`Requested audience ... has not been whitelisted by the OAuth 2.0 Client`).

### Token format and where it is validated

Hydra issues opaque access tokens by default and JWT access tokens if `strategies.access_token: jwt` is set globally or `access_token_strategy: jwt` on a client (`client/client.go`, field `AccessTokenStrategy`). Chapter 03's candidate keeps the default. The format decides where step 2 happens.

| | A. Opaque, validated by introspection | B. JWT, validated locally in the API | C. Either, validated by Oathkeeper in front of the API |
|---|---|---|---|
| How | API calls Hydra's admin `POST /admin/oauth2/introspect` per request (or per short cache window) | API verifies the RS256 signature with Hydra's JWKS, then `iss`, `aud`, `exp`, `nbf` | Oathkeeper rule with `oauth2_introspection` or `jwt` authenticator; API trusts headers or a minted token from Oathkeeper |
| Revocation | Effective on the next request (RFC 7662 §4: the server "MUST determine whether or not such a revocation has taken place") | **Not seen until `exp`** (run: revoked token still `200`) | Same as the authenticator chosen |
| Hydra dependency per request | Yes: the API is down when Hydra's admin port is | No: only JWKS fetches | Yes for introspection |
| Network | The API must reach Hydra's **admin** port, which has no authentication ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]); NetworkPolicy allows exactly this caller | Only Hydra's public JWKS | Only Oathkeeper reaches Hydra admin; the API must be reachable only from Oathkeeper |
| Token contents visible to clients | None | Everything in the payload, readable by anyone holding the token ([[11 - JWT Anatomy]]) | As A or B |
| Main trap | Forgetting the `token_use` check (a refresh token introspects as active) | Forgetting that Hydra JWT access tokens carry `typ: JWT`, so RFC 9068's `typ` check cannot be applied; another claim must tell access tokens from ID tokens | Oathkeeper checks `iss` and `aud` only when configured and never checks `typ` ([[13 - JWT Validation and Attacks]]) |

> [!warning] Trap
> Hydra's own configuration schema describes the `jwt` access token strategy with the words "jwt is a bad idea" (quoted in [[11 - JWT Anatomy]]). The schema's reasoning is the revocation column above. If you choose JWTs, the access token lifetime is your revocation delay: this demo uses 15 minutes (`ttl.access_token: 15m`), while chapter 03's candidate keeps Hydra's 1-hour default.

### Callers, clients and grants

| Caller | Client (from chapter 03) | Grant | Client authentication | Token reaches the API as |
|---|---|---|---|---|
| A person at a terminal | `homelab-cli` (public) | Authorization code with PKCE and a loopback redirect, or the device authorization grant ([[07 - Device Authorization Flow]]) | None: a public client cannot keep a secret ([[07 - OAuth for Native Apps and CLIs]]) | Access token with `sub` = Kratos identity ID, audience requested |
| CI (`my_site` workflows, future deploy jobs) | `ci-deployer` (confidential) | Client credentials, or the RFC 7523 JWT bearer grant with the CI platform's own signed token ([[03 - CI and CD Workload Identity Federation]]) | `private_key_jwt` with an ES256 key (chapter 03 D7) | Access token with `sub` = `ci-deployer`, no person |
| A cron job or script acting as you | None in Hydra | None: open-source Ory issues no personal access tokens (PATs) | A PAT service you build, or a dedicated machine client | Depends on decision D8 |
| One of your APIs calling another for a person | None | Hydra v26.2.0 has no RFC 8693 token exchange ([[08 - Token Exchange]]) | | Forward the person's token with both audiences, or use a machine token plus a user-context header (chapter 02 D6) |

The API tells people from machines by the token, not by trust: a machine token has `sub` equal to its `client_id`, and the person check (step 5) has no Keto relationships for it. The run shows `ci-deployer` allowed to deploy and refused on the DAG endpoint by scope before Keto is asked.

### Lifetimes and refresh

Of the callers of your API, only the CLI holds refresh tokens (`offline_access`); the refresh tokens of the Grafana, Airflow and gateway clients stay inside those tools. Hydra's defaults and verified behaviour, from Module 03 and 04 captures:

| Setting | Hydra v26.2.0 | Consequence for the contract |
|---|---|---|
| `ttl.access_token` | Default 1 hour; 15 minutes in this demo | Upper bound on how long a JWT outlives revocation |
| `ttl.refresh_token` | Default `720h` (`spec/config.json`) | 30 days of CLI access without a new login |
| Refresh rotation | Every refresh returns a new refresh token; the lifetime restarts with each rotation (sliding), so an active CLI never has to log in again ([[05 - Refresh Tokens and Rotation]]) | There is no absolute session cap unless you build one (decision D6) |
| Reuse detection | Presenting an already-used refresh token revokes the whole grant ([[14 - Access, ID and Refresh Tokens]]) | A stolen and used refresh token logs the real CLI out, which is the signal |
| Revocation | `POST /oauth2/revoke` on the public port with client authentication | Effective for introspection immediately; for JWTs only at `exp` |

### Error contract

RFC 6750 §3.1 defines three error codes and their status codes. The candidate API follows them exactly, and adds one rule for the step that RFC 6750 does not cover:

| Situation | Status | `WWW-Authenticate` | Source |
|---|---|---|---|
| No credentials sent | 401 | `Bearer realm="homelab-api"`, no error code | RFC 6750 §3.1: "the resource server SHOULD NOT include an error code or other error information" |
| Token missing, malformed, expired, revoked, wrong audience, wrong token type | 401 | `error="invalid_token"` | §3.1: "The access token provided is expired, revoked, malformed, or invalid for other reasons" |
| Token valid but lacks the endpoint's scope | 403 | `error="insufficient_scope"`, `scope="homelab.write"` | §3.1: "SHOULD respond with the HTTP 403 (Forbidden) status code and MAY include the "scope" attribute" |
| Token valid and scoped, person not permitted (Keto) | 403 | None | Contract rule: the token is fine, so asking the client for a new token would not help |
| Malformed request (two tokens, bad parameter) | 400 | `error="invalid_request"` | §3.1 |

The API adds `Cache-Control: no-store` to every response, because responses carry per-person data. The `error_description` text is for developers and logs, not for end users; whether to send it in production is part of decision D3.

## Seeing it: a contract test against Hydra and Keto

`demos/10-capstone/04-api-contracts/` runs Hydra v26.2.0 with chapter 03's hardened settings (PKCE enforced, `strategies.scope: exact`) plus 15-minute access tokens, Keto v26.2.0 with chapter 03's permission model in strict mode, and a Go program (standard library only) that:

- registers every client twice, once with `access_token_strategy: opaque` and once with `jwt` (suffix `-jwt`), plus one public client whose `client_id` is the literal string `https://api.lab.sanskararora.in`;
- obtains tokens with the authorization code flow and PKCE, accepting login and consent directly through Hydra's admin API with fixed subjects for Asha, Kabir and Ravi (standing in for Kratos and the consent app; [[05 - Capstone Sequence Diagrams]] traces the full path), and with client credentials and `private_key_jwt` for `ci-deployer`;
- writes chapter 03's relationships to Keto (Asha operates the `backup_check` DAG; Ravi administers Airflow through `platform-admins`; Kabir has nothing);
- serves the API from `contract.json` twice: verifier A on port 24710 introspects, verifier B on port 24711 validates JWTs locally;
- sends the same requests to both.

The heart of verifier A:

```go
func viaIntrospection(tok string) (*principal, error) {
	_, r, _ := call("POST", hydraAdmin+"/oauth2/introspect", url.Values{"token": {tok}}, nil)
	if r["active"] != true {
		return nil, &authError{401, "invalid_token", "introspection: active=false"}
	}
	if r["token_use"] != "access_token" {
		return nil, &authError{401, "invalid_token", fmt.Sprintf("introspection: active=true but token_use=%v", r["token_use"])}
	}
	if !slices.Contains(strs(r["aud"]), contract.Audience) {
		return nil, &authError{401, "invalid_token", fmt.Sprintf("audience %v does not include this API", strs(r["aud"]))}
	}
	return &principal{fmt.Sprint(r["sub"]), fmt.Sprint(r["client_id"]), strs(r["scope"])}, nil
}
```

Verifier B checks, in order: three-part JWT, `alg` is `RS256`, `kid` known (refetching the JWKS once for an unknown `kid`, [[12 - JWT Algorithms, Keys and JWKS]]), signature, `iss` exactly equal to the contract's issuer, `exp` present and in the future, `nbf`, `aud` containing the API's audience, and finally the presence of an `scp` claim. Then both verifiers run the same scope and Keto checks:

```go
if ep.Scope != "" && !slices.Contains(p.scopes, ep.Scope) {
	fail(403, "insufficient_scope", "token lacks "+ep.Scope, ep.Scope)
	return
}
if ep.Permission != "" && !ketoAllows(ep.Permission, p.sub) {
	w.WriteHeader(403) // the token is fine; the person is not allowed: no WWW-Authenticate error
	json.NewEncoder(w).Encode(map[string]string{"error": "forbidden", "error_description": "Keto denied " + ep.Permission})
	return
}
```

> [!warning] Toy code
> The API runs on plain HTTP, Hydra runs with `--dev`, login and consent are accepted by the program instead of Kratos and a consent app, and the JWT verifier is a minimal hand-written one so every check is visible. Use a maintained JOSE library in a real service ([[13 - JWT Validation and Attacks]]). The `ci-deployer` key pair is generated in memory on every run.

Run it with `demos/10-capstone/04-api-contracts/run.sh` (it needs `hydra` and `keto` from `demos/build-ory.sh`, or `ORY_BIN`). Output (Hydra and Keto built from the v26.2.0 tag, Go 1.27.4, captured 2026-11-29; a second run produced byte-identical output, because tokens are printed only as their prefix and lifetimes in minutes):

```text
run on 2026-11-29 with hydra v26.2.0 and keto v26.2.0, go1.27.4

== 1. What the API receives (Asha, homelab-cli, scope homelab.read homelab.write, audience requested)
  A opaque, ory_at_...: introspection active=true token_use=access_token client_id=homelab-cli sub=a5a5a5a5-0000-4000-8000-000000000001 aud=[https://api.lab.sanskararora.in] scope="openid offline_access homelab.read homelab.write" lifetime=15m
  B JWT: header alg=RS256 typ=JWT | claims [aud client_id exp ext iat iss jti nbf scp sub]
         aud=[https://api.lab.sanskararora.in] client_id=homelab-cli-jwt scp=[openid offline_access homelab.read homelab.write] lifetime=15m
  refresh token ory_rt_... introspected: active=true token_use=refresh_token
  Grafana's access token for Asha (no audience requested): aud=[] scope="openid email"
  ci-deployer token without an audience parameter: sub=ci-deployer aud=[] scope="homelab.deploy"

== 2. Hydra refuses before the API is involved (strategies.scope exact, audience allow-list)
  homelab-cli asks for homelab.deploy:           invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 2.0 Client is not allowed to request scope 'homelab.deploy'.
  homelab-cli asks for another audience:         invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Requested audience 'https://grafana.lab.sanskararora.in' has not been whitelisted by the OAuth 2.0 Client.
  homelab-cli asks for homelab.* (wildcard):     invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 2.0 Client is not allowed to request scope 'homelab.*'.
  ci-deployer asks for homelab.write as well:    HTTP 400 invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 2.0 Client is not allowed to request scope 'homelab.write'.

== 3. The same requests against both verifiers
  request                                                    | A introspection                              | B local JWT
  no Authorization header             GET  /v1/me            | 401 challenge, no error                      | 401 challenge, no error
  garbage token                       GET  /v1/me            | 401 "invalid_token"                          | 401 "invalid_token"
  Asha read+write                     GET  /v1/backups       | 200 sub=a5a5a5a5                             | 200 sub=a5a5a5a5
  Asha read-only                      POST /v1/backups       | 403 "insufficient_scope"                     | 403 "insufficient_scope"
  Asha read+write, DAG operator       POST /v1/dags/.../runs | 200 sub=a5a5a5a5                             | 200 sub=a5a5a5a5
  Kabir read+write, no relationship   POST /v1/dags/.../runs | 403 Keto denied Dag:backup_check#trigger     | 403 Keto denied Dag:backup_check#trigger
  Grafana's access token for Asha     GET  /v1/me            | 401 "invalid_token"                          | 401 "invalid_token"
  homelab-cli ID token as bearer      GET  /v1/me            | 401 "invalid_token"                          | 401 "invalid_token"
  ID token, client_id = API audience  GET  /v1/me            | 401 "invalid_token"                          | 401 "invalid_token"
  refresh token as bearer             GET  /v1/me            | 401 "invalid_token"                          | 401 "invalid_token"
  ci-deployer                         POST /v1/deployments   | 200 sub=ci-deplo                             | 200 sub=ci-deplo
  ci-deployer                         POST /v1/dags/.../runs | 403 "insufficient_scope"                     | 403 "insufficient_scope"
  ci-deployer, no audience requested  POST /v1/deployments   | 401 "invalid_token"                          | 401 "invalid_token"
  Asha, token revoked at Hydra        GET  /v1/me            | 401 "invalid_token"                          | 200 sub=a5a5a5a5

== 4. Why each refusal happened (error_description from the API)
  Grafana's token, A:                      audience [] does not include this API
  Grafana's token, B:                      audience [] does not include this API
  homelab-cli ID token, A:                 introspection: active=false
  homelab-cli ID token, B:                 audience [homelab-cli-jwt] does not include this API
  ID token with client_id = audience, A:   introspection: active=false
  ID token with client_id = audience, B:   signature, iss, aud, exp all valid, typ=JWT, but no scp claim: not an access token
  refresh token, A:                        introspection: active=true but token_use=refresh_token
  refresh token, B:                        not a JWT
  ci-deployer without audience, A:         audience [] does not include this API
  revoked, A:                              introspection: active=false
  insufficient scope, full header:         WWW-Authenticate: Bearer realm="homelab-api", error="insufficient_scope", error_description="token lacks homelab.write", scope="homelab.write"
  no credentials, full header:             WWW-Authenticate: Bearer realm="homelab-api"
```

### Reading the output

- **Section 1, what arrives.** The opaque token (`ory_at_...`) tells the API nothing by itself; introspection returned `active`, `token_use`, `client_id`, `sub` (Asha's identity UUID), `aud` and `scope`. The JWT carried the same facts in claims, with scopes as an `scp` list and a `typ` header of `JWT`, not RFC 9068's `at+jwt`. Both lived exactly 15 minutes. The refresh token introspected as **active**, distinguishable only by `token_use=refresh_token`. Grafana's token and `ci-deployer`'s token without the `audience` parameter both had `aud=[]`: Hydra does not fill in a client's registered audience by itself.
- **Section 2, Hydra's share of the contract.** With `strategies.scope: exact`, Hydra refused a scope the client is not registered for, refused `homelab.*` as an unknown scope, and refused an audience outside the client's allow-list. These refusals happen before any token exists, which is why the client registrations (chapter 03 D7) are part of the API contract.
- **Section 3, rows 1 to 6, the normal cases.** No credentials gave a bare challenge with no error code, as RFC 6750 §3.1 asks. A read-only token was refused on a write endpoint with `insufficient_scope`. Asha's write token triggered the DAG because Keto allowed `Dag:backup_check#trigger`; Kabir's token had the same scopes and was refused by Keto with a plain `403`. Scopes and permissions are independent checks, and both were needed.
- **Section 3, rows 7 to 10, tokens of the wrong kind.** Grafana's access token for Asha is a perfectly valid Hydra token for the same person, and both verifiers refused it only because of the audience check. The CLI's ID token was refused by A (Hydra does not introspect ID tokens as active) and by B on audience (its `aud` is the client ID). The refresh token was refused by A only because of the `token_use` check, and by B because it is not a JWT.
- **The ID token row is the warning.** Section 4 shows what stopped the ID token of the client named `https://api.lab.sanskararora.in` in verifier B: signature, issuer, audience and expiry were all valid, because an ID token's `aud` is its client ID and that client ID equals the API's audience string. Only the `scp` check caught it. Hydra's admin API accepted that `client_id` without complaint. A verifier that follows RFC 9068 except for the `typ` check (which it cannot apply, because Hydra sends `typ: JWT` on both kinds of token) would accept it.
- **Rows 11 to 13, the machine caller.** `ci-deployer` deployed, was refused on the DAG endpoint by scope, and was refused everywhere when it forgot to ask for the audience.
- **Row 14, revocation.** After `POST /oauth2/revoke`, verifier A refused the token on the next request. Verifier B accepted it, and will until `exp`, 15 minutes after issue. This single row is the difference between the token formats.
- **Stability.** Both runs printed identical output. Token values, JWT signatures and the `ci-deployer` key are random per run and are never printed in full.

## How it looks in Ory

- **Hydra** issues every token in the contract. The contract depends on four of its settings: `strategies.scope: exact`, `strategies.access_token` (or each client's `access_token_strategy`), `ttl.access_token` and `ttl.refresh_token`; and on each client's `scope`, `audience`, `grant_types` and `token_endpoint_auth_method`. Hydra's introspection endpoint is only on the admin port and does not check the caller or the audience: RFC 7662 §4 says the server "MUST require authentication of protected resources that need to access the introspection endpoint", so in this design the network (NetworkPolicy) is that authentication.
- **The consent app** decides what a token contains: it must grant only the requested scopes and audience, never more ([[09 - Hydra and Kratos Together]]), and it is where groups or `acr` would be copied into tokens if the API needs them.
- **Keto** answers step 5, keyed by the token's `sub`, which is the Kratos identity ID when Kratos is the login provider. Every Keto check from an API is a call to Keto's read port; its write port must stay reachable only from your admin tooling ([[08 - Keto APIs, Deployment and Testing]]).
- **Oathkeeper**, if chosen (decision D3), can do steps 2 and 3 with its `oauth2_introspection` authenticator (with `target_audience` set; it already refuses introspected tokens whose `token_use` is not `access_token`, `pipeline/authn/authenticator_oauth2_introspection.go`) or its `jwt` authenticator (with `trusted_issuers` and `target_audience` set, and `exp` required explicitly), and even step 5 with a `remote_json` authorizer to Keto ([[02 - Oathkeeper Rules]], [[09 - Integrating Keto into Apps and Gateways]]).
- **Kratos** does not appear in the API contract at all: APIs receive Hydra tokens, not Kratos sessions. A browser UI on the same hostname as Kratos could use the Kratos session instead; that is a different contract ([[10 - Tokens vs Sessions]]).

## In the homelab

Nothing in the lab repository implements an API like this yet; everything here is a preview of what [[06 - Deploying Kratos and Hydra with Flux]] and [[10 - Securing Your Own Tools, APIs and CLIs]] would add.

- **Hostname.** The candidate audience is `https://api.lab.sanskararora.in`. A LAN-only API fits the existing `*.lab.sanskararora.in` HTTPS listener and wildcard certificate on Envoy Gateway without changes (`infrastructure/configs/envoy-gateway-setup.yaml`). A public API would need a tunnel route, with the tunnel-bypasses-Envoy fact from chapter 01 (decision D7).
- **Network paths the contract creates.** Verifier A needs API pod to Hydra admin port 4445 (NetworkPolicy allow). Verifier B needs API pod to Hydra public port 4444 for the JWKS. Every endpoint with a permission needs API pod to Keto read port 4466. Chapter 06's NetworkPolicies are written with these callers in mind.
- **CI.** The `my_site` workflows today call `hooks.sanskararora.in` with a Cloudflare Access service token plus Flux's HMAC (chapter 01, "Machines"). Moving them to `ci-deployer` is optional (decision D4) and would need the `hooks` endpoint or a new deploy API to accept Hydra tokens.
- **Existing automation.** Scripts that call Airflow with the admin login keep doing so until [[10 - Securing Your Own Tools, APIs and CLIs]] gives them their own credentials. The contract here does not change Airflow's or Grafana's APIs.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Grafana's token works on your API | API does not check the audience; Hydra issued Grafana's token with `aud=[]` |
| A refresh token works as an access token | Introspection-based API checks `active` but not `token_use` |
| An ID token works as an access token | JWT verifier checks only signature, `iss`, `aud`, `exp`, and a client's `client_id` equals the API's audience string; Hydra's `typ: JWT` cannot tell the token kinds apart |
| Every CI call fails with `401 invalid_token` after a change | The CI job stopped sending the `audience` parameter; its tokens now have an empty audience |
| A revoked CLI token keeps working for up to 15 minutes | JWT access tokens validated locally; revocation is visible only through introspection |
| Every user can call write endpoints | Scope checked, person never checked (no Keto or group check) |
| Hydra refuses the CLI login with `invalid_scope` | The client asks for a scope it is not registered for (`exact` strategy), or a wildcard |
| API answers 500 or hangs when Hydra restarts | Introspection on every request with no timeout and no fail-closed handling |
| `insufficient_scope` loops in the CLI | Client re-requests a token with the same scopes; the `scope` attribute in `WWW-Authenticate` tells it what to ask for, and the client registration must allow it |
| JWT validation fails right after a Hydra key rotation | API caches the JWKS and does not refetch on an unknown `kid` |

## Debugging

- **Introspect what the API received.** `curl -s -d token=<token> http://<hydra-admin>:4445/admin/oauth2/introspect` from a place allowed to reach the admin port. Read `active`, `token_use`, `aud`, `scope`, `client_id`, `sub`. Never paste a live token into a shared channel or a website ([[02 - Inspecting and Validating Tokens Safely]]).
- **Decode a JWT locally.** Split on `.`, base64url-decode the first two parts; check `typ`, `kid`, `aud`, `scp`, `exp`.
- **Check the client, not the token.** `GET /admin/clients/<id>` shows the registered `scope`, `audience` and `access_token_strategy`. Most contract failures are registration mismatches.
- **Explain a Keto denial.** `GET /relation-tuples/expand` on Keto's read port for the object and relation the endpoint names ([[05 - Check, Expand, List and Graph Traversal]]).
- **Replay the contract test after any change** to Hydra settings, client registrations or the API's verifier. The fourteen rows in section 3 are the regression test; [[12 - Capstone Test Plan]] can reuse them.

## When to use which token format

| Situation | Format that fits | Why |
|---|---|---|
| Revocation must be immediate (offboarding, stolen CLI token) | Opaque with introspection | Row 14 |
| The API must keep working while Hydra's admin port is briefly unavailable | JWT with local validation | No per-request call to Hydra |
| The API is only reachable through Oathkeeper | Either, validated by Oathkeeper | One place configures audience and issuer checks |
| Tokens are passed through systems you do not control | Opaque | Nothing readable in the token |
| Many APIs, high request rate | JWT, or introspection with a short cache | Introspection per request multiplies load on Hydra |
| Homelab with one API and one person | Either; the revocation delay is the deciding factor | Load is negligible |

## Decisions for you

Every decision below is yours. Each lists options with their trade-offs and the open decisions of chapters 01 to 03 (and the open items from earlier modules) that it closes or depends on.

### D1. How scopes are named

Depends on: chapter 03 D6 (Keto now or later) and D2 (where groups live): the less policy in Keto, the more weight scopes carry.

| Option | Pros | Cons |
|---|---|---|
| A. Coarse verbs per API (`homelab.read`, `homelab.write`, `homelab.deploy`) | Matches chapter 03's candidate clients; short consent text | A write token reaches every write endpoint the person may call |
| B. Resource and action (`backups:read`, `dags:trigger`) | Least privilege per client | More registrations; each new endpoint is a client change |
| C. One scope per API, all policy in Keto | Simplest registration | A stolen token can do everything the person can |

### D2. Opaque or JWT access tokens

Closes: "DECIDE opaque vs JWT access tokens for capstone APIs" ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]); "APIs: opaque+introspection vs short-lived JWTs" ([[07 - Threat Model - Machine-to-Machine Services]]); "If enabling Hydra JWT access tokens: shorten ttl.access_token; every verifier checks aud and refetches JWKS on unknown kid" (Module 02).

| Option | Pros | Cons |
|---|---|---|
| A. Opaque, introspection (chapter 03's candidate) | Immediate revocation; nothing readable in the token; introspection also exposes tokens forged with a leaked signing key, because Hydra never stored them ([[07 - Threat Model - Machine-to-Machine Services]]) | API needs Hydra's unauthenticated admin port; Hydra on the request path |
| B. JWT, local validation, short `ttl.access_token` | No per-request Hydra call | Revocation waits for `exp`; verifier must require a claim only access tokens have (`scp` or `client_id`) |
| C. Per client: opaque for the CLI (revocable), JWT for CI (high volume) | Each caller gets the trade-off that suits it | Two verification paths in every API |

### D3. Where tokens are validated

Closes: "whether Oathkeeper fronts introspection" ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]). Depends on: chapter 02 D1 (Oathkeeper in the architecture or not) and D5 (admin API isolation).

| Option | Pros | Cons |
|---|---|---|
| A. In each API (Go middleware, [[10 - Securing Your Own Tools, APIs and CLIs]]) | No extra hop; the contract test runs against the API itself | Every API repeats the checks; each needs a NetworkPolicy to Hydra admin (D2 A) |
| B. Oathkeeper in front (`oauth2_introspection` or `jwt`, plus `remote_json` to Keto) | One place for audience, issuer and permission checks; only Oathkeeper reaches Hydra admin | One more component; its defaults check `iss` and `aud` only when configured; the API must be unreachable except through Oathkeeper |
| C. Envoy Gateway's `jwt` provider | No new component | JWT only; captured accepting tokens without `exp` ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]); no introspection, no Keto |

### D4. How machines authenticate

Closes, together with chapter 03 D7: "DECIDE capstone machine auth: RFC 7523 JWT-bearer with Kubernetes service account tokens vs private_key_jwt" ([[07 - Threat Model - Machine-to-Machine Services]]); "DECIDE ... which CI jobs may exchange tokens at Hydra" ([[11 - CLI and Automation Access]]).

| Option | Pros | Cons |
|---|---|---|
| A. `private_key_jwt` with a stored key per machine client (the run) | No shared secret; key rotation with two keys in the client's JWKS | A long-lived private key to store (ties to the key-vault item in the lab's `todo.md`) |
| B. JWT bearer grant with GitHub Actions or Kubernetes service account tokens | No stored machine key at all | Hydra trust pins issuer and subject only; never `allow_any_subject` ([[15 - Threat Model - CLI Tools and CI Pipelines]]); more setup |
| C. Keep CI on the Cloudflare Access service token and Flux HMAC; no machine clients in Hydra yet | Nothing to change today | Two machine-credential systems later; the lab's Cloudflare README says service tokens "last a year" ([[15 - Threat Model - CLI Tools and CI Pipelines]]) |

### D5. How the CLI logs a person in

Depends on: chapter 03 D7 (the `homelab-cli` client exists only if you build CLIs).

| Option | Pros | Cons |
|---|---|---|
| A. Loopback redirect with PKCE | Best experience on a machine with a browser; phishing-resistant if passkeys are used | Needs a browser on the same machine |
| B. Device authorization grant | Works over SSH and on headless machines | User codes can be phished; set `user_code.entropy_preset: medium` ([[07 - Device Authorization Flow]]) |
| C. Both, the CLI chooses | Each situation gets the right flow | Two flows to test and secure |

### D6. Token lifetimes and the absolute cap for CLI sessions

Closes: "an absolute session cap for homelab CLIs (Hydra refresh lifetime is sliding)" ([[05 - Refresh Tokens and Rotation]]). Depends on: chapter 03 D5 (Kratos session lifetimes).

| Option | Pros | Cons |
|---|---|---|
| A. Hydra defaults with 15-minute access tokens, 720-hour sliding refresh | An active CLI never asks for a login | No absolute cap: a stolen refresh token used regularly lives forever |
| B. Shorter refresh lifetime (for example 24 hours) | Bounded exposure | A daily login in the CLI |
| C. Your own absolute cap: the API or a small job revokes grants older than N days with `DELETE /admin/oauth2/auth/sessions/consent?subject=...&client=homelab-cli` | Long convenience with a hard limit | Code you write and schedule |

### D7. Which networks reach the API

Depends on: chapter 01 D3 (which hostnames stay public) and chapter 02 D2 (how the public path is covered).

| Option | Pros | Cons |
|---|---|---|
| A. LAN only on `api.lab.sanskararora.in` | Fits the existing listener and certificate; no internet exposure | CI runners on GitHub cannot reach it without a tunnel route |
| B. Public through the tunnel as well | CI and remote CLIs work | The tunnel bypasses Envoy, so validation must be in the API (D3 A) or the tunnel routed through the gateway |
| C. LAN for people, a separate narrow public endpoint for CI deploys only | Smallest public surface | Two entry points to keep consistent |

### D8. Whether to offer personal access tokens

Closes: "DECIDE if building homelab tools: offer PATs at all" ([[11 - CLI and Automation Access]]).

| Option | Pros | Cons |
|---|---|---|
| A. No PATs: scripts use the CLI's refresh token or a machine client | Nothing extra to build | Cron jobs acting as you hold a refresh token |
| B. A small PAT service you build (hashed tokens, owner, scopes, expiry) | Long-lived, narrowly scoped script credentials | You own its security; Hydra revocation does not reach PATs ([[11 - CLI and Automation Access]]) |
| C. Wait for Ory's API key service | Maintained by Ory | Ory Talos is alpha today ([[15 - API Keys and Service Credentials]]) |

### Summary list

- [ ] D1: scope names (A coarse verbs, B resource and action, C one per API plus Keto).
- [ ] D2: token format (A opaque and introspection, B JWT and local validation, C per client).
- [ ] D3: validation point (A each API, B Oathkeeper, C Envoy `jwt`).
- [ ] D4: machine authentication (A `private_key_jwt`, B JWT bearer with platform tokens, C keep today's Cloudflare Access token).
- [ ] D5: CLI login (A loopback with PKCE, B device grant, C both).
- [ ] D6: lifetimes (A defaults, B shorter refresh, C your own absolute cap).
- [ ] D7: API exposure (A LAN only, B public too, C LAN plus a narrow CI endpoint).
- [ ] D8: personal access tokens (A none, B your own service, C wait for Ory).

## Key takeaways

- An API contract fixes five checks in order: a bearer token is present, it is a valid access token from your issuer, it is for this API, the client was granted the scope, and the person is permitted. The last two are different questions.
- Hydra issues tokens with an empty audience unless the client asks for one, so an API that skips the audience check accepts every Hydra token, including Grafana's.
- With introspection, check `token_use`: a refresh token introspects as active. With local JWT validation, require a claim only access tokens carry, because Hydra sends `typ: JWT` on ID and access tokens alike.
- A Hydra ID token for a client whose `client_id` equals your audience passes signature, issuer, audience and expiry checks; forbid such client IDs in your registration policy and require `scp` in the verifier.
- Opaque tokens with introspection give immediate revocation; locally validated JWTs keep working until `exp`. The access token lifetime is the revocation delay.
- RFC 6750 gives the error contract: a bare challenge without credentials, `invalid_token` with 401, `insufficient_scope` with 403 and the needed scope. A permission denial is a plain 403.
- Hydra's scope and audience allow-lists are part of the API contract: `strategies.scope: exact` refuses unregistered scopes and wildcards before any token exists.

## Common misconceptions

- **"A valid signature from our IdP means the token is for us."** Every Hydra token is signed by the same keys; only the audience says which API it is for.
- **"Scopes are permissions."** Scopes limit what a client may do for a person; whether the person may do it is a separate check.
- **"Revoking a token at Hydra stops it everywhere."** Only where the API asks Hydra (introspection). A locally validated JWT works until it expires.
- **"Active means usable as an access token."** A refresh token is active too.
- **"The `typ` header separates access tokens from ID tokens."** RFC 9068 says it should, but Hydra v26.2.0 sends `typ: JWT` on both.
- **"Machine tokens need a person behind them."** A client-credentials token has `sub` equal to the client ID; the API must decide explicitly what machines may do.

## Self-check questions

1. Why was Grafana's access token for Asha refused by both verifiers, and which line of section 1 explains it?
2. What did verifier A check that stopped the refresh token, and what would have happened without that check?
3. Which checks did the ID token of the client named `https://api.lab.sanskararora.in` pass in verifier B, and which check stopped it?
4. Kabir's token had `homelab.write`. Why was he refused on the DAG endpoint, and why does the response carry no `WWW-Authenticate` error?
5. Why did verifier B accept the revoked token, and what bounds how long it will?
6. What does RFC 6750 say a resource server should send when a request carries no credentials at all?

> [!success]- Answers
> 1. Grafana did not request an audience, and Hydra issued its token with `aud=[]` (section 1). Both verifiers require `https://api.lab.sanskararora.in` in `aud`, so the token was `invalid_token`.
> 2. It required `token_use` to be `access_token`. Introspection returned `active=true` with `token_use=refresh_token`; without the check, the refresh token would have been accepted as Asha's access token, with a 30-day lifetime instead of 15 minutes.
> 3. Signature, `iss`, `aud` and `exp`: an ID token's audience is its client ID, which equalled the API's audience string. Only the requirement for an `scp` claim stopped it.
> 4. Scopes limit the client, not the person. The Keto check `Dag:backup_check#trigger` found no relationship for Kabir. The token itself was fine, so a token error (which tells the client to get a new token) would be wrong; the API returns a plain `403 forbidden`.
> 5. It validates the signature and claims locally and never asks Hydra, so it cannot see the revocation. It accepts the token until `exp`, which is `ttl.access_token` (15 minutes) after issue.
> 6. RFC 6750 §3.1: a `401` with a `WWW-Authenticate: Bearer` challenge, and the resource server "SHOULD NOT include an error code or other error information".

## Exercises

1. Remove the `token_use` check from verifier A and rerun. Which row of section 3 changes, and what lifetime does the accepted token have?
2. Remove the `scp` requirement from verifier B and rerun. Write the client-registration rule that would prevent the same hole even without it, and add it to `demos/08-threat-models/03-oauth-clients/audit.py`.
3. Switch the contract to option B of D1 (`backups:read`, `backups:write`, `dags:trigger`, `deployments:create`), update the client registrations, and rerun. How many client changes did one new endpoint cost?
4. Add a short introspection cache (30 seconds) to verifier A and measure how long a revoked token now survives.
5. Change `ttl.access_token` to `5m` and run row 14 again after five minutes. When does verifier B finally refuse the revoked token?

## What changed in your mental model?

Before: protecting an API means "validate the JWT". After: a contract has five checks, and two of them (audience and token kind) are exactly where valid tokens from your own identity provider get misused. Hydra's defaults leave the audience empty unless asked for, a refresh token introspects as active, and its ID and access tokens carry the same `typ`. The token format is a revocation decision, the scope names are a delegation decision, and the person's permission is a separate check in Keto or groups.

## Can you explain this to a teammate?

A teammate's API "checks the JWT signature and expiry; that's what everyone does". Using rows 7, 9, 10 and 14 of section 3, explain in two minutes which valid Hydra tokens that API would accept that it should not, and what each missing check is.

## Red-team this design

> The homelab API validates Hydra JWT access tokens with a library: signature, issuer and expiry. Scopes are `admin` and `user`; the CLI requests `admin` for Ravi and `user` for everyone else, and the API grants admin actions to any token with `admin`. Access tokens live 24 hours so the CLI rarely refreshes. CI uses `client_secret_post` with a secret stored as a repository secret. Clients are registered by a script that takes the `client_id` from a config file.

What can go wrong?

> [!success]- Discussion
> - **No audience check:** Grafana's and Airflow's access tokens for the same person work on the API (row 7).
> - **No token-kind check:** if any client's `client_id` equals the API's audience, or if the issuer is shared with other APIs that accept ID tokens, an ID token passes; Hydra's `typ: JWT` cannot catch it (row 9).
> - **`admin` scope as a role:** any person can make the CLI request `admin`, because Hydra checks only that the client may request it. Admin rights belong in Keto or `metadata_public`, checked per person.
> - **24-hour JWTs:** a revoked or offboarded person keeps access for up to a day (row 14).
> - **Shared CI secret:** replayable from anywhere; Hydra secret rotation has no overlap. Prefer `private_key_jwt` or the JWT bearer grant (D4).
> - **Client IDs from a config file:** nothing stops `client_id: https://api.lab.sanskararora.in`; add a registration rule.
> - **Better design:** audience check, `scp` required, short access tokens or introspection, coarse or resource scopes for delegation plus Keto for people, machine clients on keys, and the contract test in CI.

## Common interview and system-design question

*"Design the authorization for an internal API that is called by a CLI on behalf of users, by CI jobs, and by other services."* A strong answer separates the caller's token from the person's permission: the authorization server issues audience-restricted access tokens with scopes that describe delegation, and the API checks permission per person and object in a policy service. It chooses the token format by revocation needs (opaque with introspection for immediate revocation, short-lived JWTs for scale), lists the validation checks explicitly (signature, issuer, audience, expiry, token kind, scope), and uses RFC 6750 error responses so clients know whether to get a new token or give up. It gives each caller a fitting grant: authorization code with PKCE or the device grant for the CLI, client credentials with private-key authentication or workload-identity tokens for CI, and forwarded user context or token exchange between services. Strong candidates mention refresh rotation and an absolute session cap, and that ID tokens and refresh tokens must never be accepted as access tokens.

## What to build next

Run exercises 1 and 2 to see each hole open and close. Then [[05 - Capstone Sequence Diagrams]] draws every login, API, CLI and logout path through the finished system, including the full login that this chapter's test replaced with admin-API calls.

**Next:** [[05 - Capstone Sequence Diagrams]]
